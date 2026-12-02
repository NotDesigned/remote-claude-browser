/**
 * A phone's soft keyboard over the mirror. The remote page keeps its height while someone types
 * (presentation.ts defers the keyboard's resize), so a field at the bottom of the page, such as
 * claude.ai's composer, ends up behind the keyboard: on iOS and Android Chrome the keyboard covers
 * the bottom of the window (the visual viewport shrinks), and in Android WebViews the window
 * shrinks and the stage clips the bottom of the page. With single-writer input the focused element
 * is the proxy, which the browser cannot usefully scroll into view (it is fixed, and focused
 * without scrolling), so the viewer moves the replay up itself: by as much as the caret line and,
 * where it fits, the bottom of the field need to be above the keyboard. It never moves the page
 * further than its bottom edge, so with no keyboard it moves nothing, and it moves back when the
 * keyboard closes or the field loses focus.
 */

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
  /** The bottom of the focused field, as it would be without a shift (when known). */
  fieldBottom?: number;
}

/**
 * How far up to move the replay (0 or more px) so that the caret line, and the field's bottom
 * where that keeps the caret in view, are above the keyboard. Never past the page's own bottom.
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
  if (geometry.fieldBottom !== undefined)
    shift = Math.max(shift, Math.min(geometry.fieldBottom + margin - bottom, room));
  return Math.round(Math.min(shift, hidden));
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
  /** Someone types in a field (the proxy, or a replay field on the legacy path). */
  editing(): boolean;
  /** The caret and its field, in viewer client coordinates, as now drawn. */
  caret(): {
    top: number;
    bottom: number;
    fieldBottom?: number;
  } | null;
  /** The bottom of the replayed page, as now drawn (null when there is none). */
  contentBottom(): number | null;
  /** The shift changed: what is drawn over the replay follows it. */
  moved?(shift: number): void;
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
    options.moved?.(shift);
  };

  const measure = () => {
    if (disposed) return;
    if (!options.editing()) return apply(0);
    const caret = options.caret();
    const content = options.contentBottom();
    if (caret === null || content === null) return;
    const visible = visibleArea(view);
    const rect = host.getBoundingClientRect();
    // What is drawn now is already moved by `shift`: measure as if it were not.
    const next = revealShift({
      visibleTop: visible.top,
      visibleBottom: visible.bottom,
      hostTop: rect.top,
      hostBottom: rect.bottom,
      contentBottom: content + shift,
      caretTop: caret.top + shift,
      caretBottom: caret.bottom + shift,
      ...(caret.fieldBottom === undefined ? {} : { fieldBottom: caret.fieldBottom + shift }),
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
    // The overlay measures its caret in a frame of its own, and a keyboard animates open.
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
