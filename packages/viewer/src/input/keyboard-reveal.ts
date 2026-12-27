/**
 * A phone's soft keyboard over the mirror. The remote page keeps its height while someone types
 * (presentation.ts defers the keyboard's resize), so a field at the bottom of the page, such as
 * claude.ai's composer, ends up behind the keyboard: on iOS and Android Chrome the keyboard covers
 * the bottom of the window (the visual viewport shrinks), and in Android WebViews the window
 * shrinks and the stage clips the bottom of the page. So the viewer moves the replay up itself: by
 * as much as the caret line and, where they fit, the field and the controls below it (a composer's
 * send button) need to be above the keyboard. It never moves the page further than its bottom edge,
 * so with no keyboard it moves nothing, and it moves back when the keyboard closes or the field loses
 * focus.
 */
import { lineAt } from "./caret-tail";
import { deepActiveElement, isTextEditable } from "./keys";
import { fieldBottom } from "./page-controls";

/** Space kept between the caret or field and the keyboard's edge. */
export const REVEAL_MARGIN = 12;

export interface RevealGeometry {
  /** The part of the window the person sees (the visual viewport), in client coordinates. */
  visibleTop: number;
  visibleBottom: number;
  /** The mirror's box. */
  hostTop: number;
  hostBottom: number;
  /** The bottom of the replayed page, as it would be without a shift. */
  contentBottom: number;
  /** The caret line, as it would be without a shift. */
  caretTop: number;
  caretBottom: number;
  /** The bottom of the focused field and its controls, as it would be without a shift. */
  fieldBottom?: number;
  /** The shift there is for this field, its caret's line and the keyboard being where they are. */
  held?: number;
}

/**
 * How far up to move the replay (0 or more px) so that the caret line, and the field's bottom
 * where that keeps the caret in view, are above the keyboard. Never past the page's own bottom. A page
 * once moved up stays there while one types in that line: suggestions under it come and go with each
 * letter.
 */
export function revealShift(geometry: RevealGeometry, margin = REVEAL_MARGIN): number {
  const top = Math.max(geometry.visibleTop, geometry.hostTop);
  const bottom = Math.min(geometry.visibleBottom, geometry.hostBottom);
  if (!(bottom > top)) return 0;
  // What lies below the visible part of the mirror: nothing without a keyboard.
  const hidden = Math.max(0, geometry.contentBottom - bottom);
  if (hidden <= 0) return 0;
  const room = Math.max(0, geometry.caretTop - top - margin);
  let shift = Math.max(0, geometry.caretBottom + margin - bottom);
  const { fieldBottom = -Infinity, held = 0 } = geometry;
  shift = Math.max(shift, Math.min(Math.max(fieldBottom + margin - bottom, held), room));
  return Math.round(Math.min(shift, hidden));
}

/** How a point of `doc`, in a frame somewhere inside `top`, maps to `top`: x + p * scale. */
export function frameTransform(
  doc: Document,
  top: Document,
): { x: number; y: number; scale: number } | null {
  let x = 0;
  let y = 0;
  let scale = 1;
  let current = doc;
  const seen = new Set<Document>();
  while (current !== top) {
    if (seen.has(current)) return null;
    seen.add(current);
    let frame: Element | null;
    try {
      frame = current.defaultView?.frameElement ?? null;
    } catch {
      return null;
    }
    if (frame === null) return null;
    const rect = frame.getBoundingClientRect();
    const layout = frame as HTMLElement;
    const ratio = layout.offsetWidth > 0 ? rect.width / layout.offsetWidth : 1;
    x = rect.left + (x + layout.clientLeft) * ratio;
    y = rect.top + (y + layout.clientTop) * ratio;
    scale *= ratio;
    current = frame.ownerDocument;
  }
  return { x, y, scale };
}

/** The caret and its field, in viewer client coordinates. */
interface CaretLine {
  field?: Element;
  top: number;
  bottom: number;
  fieldBottom?: number;
}

/** The caret line of the text field `replay` has focused, as now drawn in `viewer`. */
export function focusedCaretLine(replay: Document, viewer: Document): CaretLine | null {
  const active = deepActiveElement(replay);
  if (active === null || !isTextEditable(active)) return null;
  const map = frameTransform(active.ownerDocument, viewer);
  if (map === null) return null;
  const field = active.getBoundingClientRect();
  const selection = active.ownerDocument.getSelection();
  const range = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  const at = range !== null && active.contains(range.endContainer) ? range : null;
  const rect = at?.collapsed ? lineAt(at.endContainer, at.endOffset) : at?.getBoundingClientRect();
  // A text input's caret has no rect: its field stands for it.
  const line = rect !== undefined && rect.height > 0 ? rect : field;
  return {
    field: active,
    top: map.y + line.top * map.scale,
    bottom: map.y + line.bottom * map.scale,
    fieldBottom: map.y + fieldBottom(active) * map.scale,
  };
}

/** Where the visible part of the window is, from `visualViewport` when there is one. */
export function visibleArea(view: Window): { top: number; bottom: number } {
  const visual = view.visualViewport;
  if (visual && visual.height > 0) {
    // offsetTop is from the layout viewport, which client coordinates are relative to.
    return { top: visual.offsetTop, bottom: visual.offsetTop + visual.height };
  }
  return { top: 0, bottom: view.innerHeight };
}

export interface KeyboardRevealOptions {
  view: Window;
  host: HTMLElement;
  /** Someone types in a field of the replay. */
  editing(): boolean;
  /** The caret and its field, as now drawn (focusedCaretLine). */
  caret(): CaretLine | null;
  /** The bottom of the replayed page, as now drawn (null when there is none). */
  contentBottom(): number | null;
}

export interface KeyboardReveal {
  /** Look again (the keyboard, the caret or the focus moved). */
  update(): void;
  shift(): number;
  dispose(): void;
}

/** The CSS custom property on the mirror host that moves the replay (app.css). */
export const SHIFT_PROPERTY = "--keyboard-shift";

export function createKeyboardReveal(options: KeyboardRevealOptions): KeyboardReveal {
  const { view, host } = options;
  let shift = 0;
  /** What `shift` is for. */
  let held: { field?: Element; edge: number; line: number } | null = null;
  let frame: number | null = null;
  let followUp: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const apply = (next: number) => {
    if (next === shift) return;
    shift = next;
    if (shift > 0) {
      host.style.setProperty(SHIFT_PROPERTY, `${shift}px`);
      host.dataset.keyboardShift = String(shift);
    } else {
      host.style.removeProperty(SHIFT_PROPERTY);
      delete host.dataset.keyboardShift;
    }
  };

  const measure = () => {
    if (disposed) return;
    if (!options.editing()) return apply(0);
    const content = options.contentBottom();
    if (content === null) return;
    const visible = visibleArea(view);
    const rect = host.getBoundingClientRect();
    // Nothing is hidden, as on any computer: where the field and its controls are is not asked.
    if (content + shift - Math.min(visible.bottom, rect.bottom) < 0.5) return apply(0);
    const caret = options.caret();
    if (caret === null) return;
    const line = caret.top + shift;
    const same =
      held !== null &&
      held.field === caret.field &&
      held.edge === visible.bottom &&
      Math.abs(held.line - line) < 1;
    held = { field: caret.field, edge: visible.bottom, line };
    // What is drawn now is already moved by `shift`: measure as if it were not.
    const next = revealShift({
      visibleTop: visible.top,
      visibleBottom: visible.bottom,
      hostTop: rect.top,
      hostBottom: rect.bottom,
      contentBottom: content + shift,
      caretTop: line,
      caretBottom: caret.bottom + shift,
      ...(caret.fieldBottom === undefined ? {} : { fieldBottom: caret.fieldBottom + shift }),
      held: same ? shift : 0,
    });
    apply(next);
  };

  const update = () => {
    if (disposed || (shift === 0 && !options.editing())) return;
    if (frame === null)
      frame = view.requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    // A keyboard animates open.
    if (followUp !== null) clearTimeout(followUp);
    followUp = setTimeout(() => {
      followUp = null;
      measure();
    }, 150);
  };

  const visual = view.visualViewport;
  visual?.addEventListener("resize", update);
  visual?.addEventListener("scroll", update);
  view.addEventListener("resize", update);
  view.document.addEventListener("focusin", update);
  view.document.addEventListener("focusout", update);

  return {
    update,
    shift: () => shift,
    dispose() {
      if (disposed) return;
      apply(0);
      disposed = true;
      if (frame !== null) view.cancelAnimationFrame(frame);
      if (followUp !== null) clearTimeout(followUp);
      visual?.removeEventListener("resize", update);
      visual?.removeEventListener("scroll", update);
      view.removeEventListener("resize", update);
      view.document.removeEventListener("focusin", update);
      view.document.removeEventListener("focusout", update);
    },
  };
}
