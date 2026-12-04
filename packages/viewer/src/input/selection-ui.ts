/**
 * The handles and the 剪切 / 复制 / 粘贴 / 全选 bar of touch selection (touch-select.ts), in the
 * viewer document over the replay, under single-writer input.
 *
 * A phone's own selection handles and edit menu would belong to the focused element, which is the
 * proxy (proxy-input.ts): transparent, a few pixels wide, holding only a window of the field's
 * text, and laid out nothing like the replay's field. So they are drawn here instead, at the ends
 * of the selection the overlay draws (the page's selection with the predictions applied). A handle
 * dragged shows the new selection at once and, when let go, makes it the page's own with trusted
 * arrow presses (proxy.selectRange); the field scrolls while the finger is past its edge (the
 * replay's scroll goes to the page, pipeline/scroll.ts). The bar sits above the selection, or
 * below it where there is no room, inside what the keyboard leaves visible (keyboard-reveal.ts).
 * 复制 copies the selected text from the field's whole text, not the proxy's window; 剪切 copies
 * and then deletes it as a Backspace over it would; 粘贴 types the clipboard over it; 全选 is the
 * select-all the gateway maps to the page's own shortcut. The clipboard is used in the tap itself
 * (a user gesture), so a phone allows it; iOS asks before handing over what it holds.
 */
import { caretRect, frameTransform, offsetAtPoint, type CaretBox } from "./caret";
import { visibleArea } from "./keyboard-reveal";
import { replayFieldText } from "./predict-overlay";
import type { ProxyInput } from "./proxy-input";
import type { TouchSelectionUi } from "./touch-select";

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Space between the bar and the selection, and kept to the visible area's edges. */
export const BAR_GAP = 10;
export const BAR_MARGIN = 8;
/** How far below the selection the handles' knobs reach (the bar goes below them). */
export const HANDLE_REACH = 26;
/** A handle's knob, and the box a finger can grab it by. */
const KNOB = 16;
const GRAB = 44;

/**
 * Where the action bar goes for a selection (or caret) box: centred over it, above it when that
 * fits in the visible area, else below it and its handles, else at the visible area's top; never
 * wider than the area allows.
 */
export function barPlacement(
  selection: Box,
  bar: { width: number; height: number },
  area: Box,
): { left: number; top: number; placement: "above" | "below" | "inside" } {
  const centre = (selection.left + selection.right) / 2;
  const left = Math.round(
    Math.max(
      area.left + BAR_MARGIN,
      Math.min(centre - bar.width / 2, area.right - BAR_MARGIN - bar.width),
    ),
  );
  const above = selection.top - BAR_GAP - bar.height;
  if (above >= area.top + BAR_MARGIN) return { left, top: Math.round(above), placement: "above" };
  const below = selection.bottom + HANDLE_REACH + BAR_GAP;
  if (below + bar.height <= area.bottom - BAR_MARGIN)
    return { left, top: Math.round(below), placement: "below" };
  // A selection taller than what is visible: over it, at the top of what is visible.
  return {
    left,
    top: Math.round(
      Math.max(area.top + BAR_MARGIN, Math.min(above, area.bottom - BAR_MARGIN - bar.height)),
    ),
    placement: "inside",
  };
}

/**
 * The selection while handle `which` is dragged to `offset`: the other end (`fixed`) stays as the
 * anchor, and the handles never cross (at least one character stays selected).
 */
export function dragSelection(
  which: "start" | "end",
  fixed: number,
  offset: number,
  length: number,
): { anchor: number; head: number } {
  const at = Math.max(0, Math.min(offset, length));
  if (which === "end") return { anchor: fixed, head: Math.min(length, Math.max(at, fixed + 1)) };
  return { anchor: fixed, head: Math.max(0, Math.min(at, fixed - 1)) };
}

/**
 * How far to scroll a field this frame while the finger is at `at`, past its visible span
 * [`low`, `high`]: faster the further out, none inside.
 */
export function autoScrollStep(at: number, low: number, high: number): number {
  const step = (distance: number) => Math.round(Math.min(24, Math.max(3, distance / 2)));
  if (at < low) return -step(low - at);
  if (at > high) return step(at - high);
  return 0;
}

/** A point in viewer coordinates, in a replay document's client coordinates. */
export function toLocal(
  point: { x: number; y: number },
  map: { x: number; y: number; scale: number },
): { x: number; y: number } {
  const scale = map.scale > 0 ? map.scale : 1;
  return { x: (point.x - map.x) / scale, y: (point.y - map.y) / scale };
}

export interface ClipboardLike {
  writeText?(text: string): Promise<void>;
  readText?(): Promise<string>;
}

export type SelectionAction = "cut" | "copy" | "paste" | "selectAll";

export interface SelectionActionsOptions {
  proxy: Pick<
    ProxyInput,
    "selectedText" | "deleteSelection" | "insertText" | "selectAll" | "selection"
  >;
  clipboard(): ClipboardLike | null;
  /** document.execCommand("copy") in the proxy, whose copy event takes the selection. */
  execCopy(): boolean;
  /** A short message in the bar (a clipboard the browser would not read). */
  notice(text: string): void;
}

export const PASTE_DENIED = "无法读取剪贴板：请允许访问，或用键盘的粘贴";
export const COPY_FAILED = "无法写入剪贴板";

/**
 * What the bar's buttons do. Each starts its clipboard call in the tap itself (the gesture a
 * phone requires); the promise is for the caller to close the bar once it is done.
 */
export function createSelectionActions(options: SelectionActionsOptions) {
  const write = (text: string): Promise<boolean> => {
    const clipboard = options.clipboard();
    if (clipboard?.writeText === undefined) return Promise.resolve(options.execCopy());
    let started: Promise<void>;
    try {
      started = clipboard.writeText(text);
    } catch {
      return Promise.resolve(options.execCopy());
    }
    return started.then(
      () => true,
      () => options.execCopy(),
    );
  };
  return {
    copy(): Promise<boolean> {
      const text = options.proxy.selectedText();
      if (text === "") return Promise.resolve(false);
      return write(text).then((done) => {
        if (!done) options.notice(COPY_FAILED);
        return done;
      });
    },
    cut(): Promise<boolean> {
      const text = options.proxy.selectedText();
      if (text === "") return Promise.resolve(false);
      const copied = write(text);
      // Deleted at once, as a Backspace would (the clipboard's answer comes later).
      const deleted = options.proxy.deleteSelection();
      return copied.then((done) => {
        if (!done) options.notice(COPY_FAILED);
        return done && deleted;
      });
    },
    paste(): Promise<boolean> {
      const clipboard = options.clipboard();
      if (clipboard?.readText === undefined) {
        options.notice(PASTE_DENIED);
        return Promise.resolve(false);
      }
      let reading: Promise<string>;
      try {
        reading = clipboard.readText();
      } catch {
        options.notice(PASTE_DENIED);
        return Promise.resolve(false);
      }
      return reading.then(
        (text) => {
          if (text === "") return false;
          options.proxy.insertText(text);
          return true;
        },
        () => {
          options.notice(PASTE_DENIED);
          return false;
        },
      );
    },
    selectAll(): Promise<boolean> {
      const selection = options.proxy.selection();
      if (selection === null || selection.text === "") return Promise.resolve(false);
      options.proxy.selectAll();
      return Promise.resolve(true);
    },
  };
}

export interface SelectionUiOptions {
  /** The viewer document. */
  doc: Document;
  proxy: ProxyInput;
  /** The replay field the proxy types into (null without one). */
  field(): HTMLElement | null;
  /**
   * A Shift+press at a point of the field (its document's client coordinates), for a selection
   * too long to walk with arrows. Optional: without it such a selection is not applied.
   */
  shiftPressAt?(field: HTMLElement, point: { clientX: number; clientY: number }): boolean;
  clipboard?(): ClipboardLike | null;
}

export interface SelectionUi extends TouchSelectionUi {
  /** Shown now (for tests and the inputlab). */
  state(): { mode: "word" | "caret" | null; bar: boolean; handles: boolean };
  close(): void;
  dispose(): void;
}

const LABELS: Record<SelectionAction, string> = {
  cut: "剪切",
  copy: "复制",
  paste: "粘贴",
  selectAll: "全选",
};

export function createSelectionUi(options: SelectionUiOptions): SelectionUi {
  const { doc, proxy } = options;
  const view = doc.defaultView!;
  const clipboard = () =>
    options.clipboard?.() ?? (view.navigator.clipboard as ClipboardLike | undefined) ?? null;

  const handle = (which: "start" | "end") => {
    const element = doc.createElement("div");
    element.setAttribute("data-select-handle", which);
    element.setAttribute("aria-hidden", "true");
    Object.assign(element.style, {
      position: "fixed",
      display: "none",
      width: `${GRAB}px`,
      pointerEvents: "auto",
      touchAction: "none",
      zIndex: "2147483001",
      userSelect: "none",
      webkitUserSelect: "none",
      webkitTouchCallout: "none",
    });
    const stem = doc.createElement("div");
    Object.assign(stem.style, {
      position: "absolute",
      left: `${GRAB / 2 - 1}px`,
      top: "0px",
      width: "2px",
      background: "var(--accent, #c6613f)",
    });
    const knob = doc.createElement("div");
    Object.assign(knob.style, {
      position: "absolute",
      left: `${(GRAB - KNOB) / 2}px`,
      width: `${KNOB}px`,
      height: `${KNOB}px`,
      borderRadius: "50%",
      background: "var(--accent, #c6613f)",
      boxShadow: "0 1px 3px rgb(0 0 0 / 30%)",
    });
    element.append(stem, knob);
    doc.body.appendChild(element);
    return { element, stem, knob };
  };
  const handles = { start: handle("start"), end: handle("end") };

  const bar = doc.createElement("div");
  bar.className = "proxy-select-bar";
  bar.setAttribute("data-select-bar", "true");
  bar.setAttribute("role", "toolbar");
  Object.assign(bar.style, {
    position: "fixed",
    display: "none",
    left: "0px",
    top: "0px",
    padding: "2px",
    borderRadius: "10px",
    background: "var(--ink, #141413)",
    color: "var(--surface, #fff)",
    boxShadow: "0 4px 14px rgb(0 0 0 / 25%)",
    font: "14px/1 system-ui, -apple-system, sans-serif",
    whiteSpace: "nowrap",
    pointerEvents: "auto",
    touchAction: "manipulation",
    zIndex: "2147483002",
    userSelect: "none",
    webkitUserSelect: "none",
    webkitTouchCallout: "none",
  });
  const buttons = new Map<SelectionAction, HTMLButtonElement>();
  for (const action of ["cut", "copy", "paste", "selectAll"] as const) {
    const button = doc.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.textContent = LABELS[action];
    button.setAttribute("data-select-action", action);
    Object.assign(button.style, {
      font: "inherit",
      color: "inherit",
      background: "transparent",
      border: "0",
      borderRadius: "8px",
      padding: "10px 12px",
      margin: "0",
      cursor: "pointer",
    });
    buttons.set(action, button);
    bar.appendChild(button);
  }
  const message = doc.createElement("span");
  Object.assign(message.style, { display: "none", padding: "10px 12px" });
  bar.appendChild(message);
  doc.body.appendChild(bar);

  let mode: "word" | "caret" | null = null;
  /** The bar is put away (after 复制) until a handle moves or a new selection is made. */
  let barAway = false;
  /** A finger is down in the replay: the bar steps aside. */
  let touching = false;
  /** Frames since the gesture that opened it ended: the proxy has focus by then. */
  let settledFrames = 0;
  let openedOn: { node: HTMLElement; key: string } | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let frame: number | null = null;
  let shown = { bar: false, handles: false };
  let drag: {
    which: "start" | "end";
    /** The selection when the drag began: what the page has. */
    from: { anchor: number; head: number };
    fixed: number;
    grab: { x: number; y: number };
    finger: { x: number; y: number };
    field: HTMLElement;
    last: { anchor: number; head: number } | null;
  } | null = null;
  let boxes: { start: CaretBox; end: CaretBox } | null = null;

  const selectionKey = (selection: { text: string; anchor: number; head: number }) =>
    `${selection.text.length}:${selection.anchor}:${selection.head}`;

  const hideAll = () => {
    bar.style.display = "none";
    handles.start.element.style.display = "none";
    handles.end.element.style.display = "none";
    shown = { bar: false, handles: false };
  };

  const close = () => {
    mode = null;
    drag = null;
    openedOn = null;
    barAway = false;
    boxes = null;
    hideAll();
    if (frame !== null) view.cancelAnimationFrame(frame);
    frame = null;
  };

  const schedule = () => {
    if (frame === null && mode !== null) frame = view.requestAnimationFrame(tick);
  };

  /** Where the ends of the selection are on screen (null: not measurable now). */
  const measure = (
    field: HTMLElement,
    selection: { text: string; anchor: number; head: number },
  ) => {
    // Only text the replay shows can be measured where it is (a prediction in flight is not).
    if (replayFieldText(field) !== selection.text) return null;
    const lo = Math.min(selection.anchor, selection.head);
    const hi = Math.max(selection.anchor, selection.head);
    const start = caretRect(field, lo, doc);
    const end = lo === hi ? start : caretRect(field, hi, doc);
    return start === null || end === null ? null : { start, end };
  };

  const placeHandle = (which: "start" | "end", box: CaretBox) => {
    const { element, stem, knob } = handles[which];
    // Hidden when its end is scrolled out of the field.
    const inside =
      box.top + box.height > box.box.top - 1 && box.top < box.box.bottom + 1 && box.height > 0;
    if (!inside) {
      element.style.display = "none";
      return false;
    }
    Object.assign(element.style, {
      display: "block",
      left: `${Math.round(box.left - GRAB / 2)}px`,
      top: `${Math.round(box.top)}px`,
      height: `${Math.round(box.height + KNOB + 12)}px`,
    });
    stem.style.height = `${Math.round(box.height)}px`;
    knob.style.top = `${Math.round(box.height - 2)}px`;
    return true;
  };

  const placeBar = (selection: Box, collapsed: boolean, all: boolean) => {
    buttons.get("cut")!.style.display = collapsed ? "none" : "";
    buttons.get("copy")!.style.display = collapsed ? "none" : "";
    buttons.get("selectAll")!.style.display = all ? "none" : "";
    bar.style.display = "block";
    const visible = visibleArea(view);
    const area = { left: 0, right: view.innerWidth, top: visible.top, bottom: visible.bottom };
    const place = barPlacement(
      selection,
      { width: bar.offsetWidth, height: bar.offsetHeight },
      area,
    );
    bar.style.left = `${place.left}px`;
    bar.style.top = `${place.top}px`;
    bar.setAttribute("data-placement", place.placement);
  };

  /** The finger's place in the field's document, inside what of it is visible. */
  const fingerInField = (field: HTMLElement, finger: { x: number; y: number }) => {
    const map = frameTransform(field.ownerDocument, doc);
    if (map === null) return null;
    const local = toLocal(finger, map);
    return { local, map };
  };

  /** The element that scrolls the field's text (the field, or a box around an editing host). */
  const scrollerOf = (field: HTMLElement): HTMLElement => {
    const fieldView = field.ownerDocument.defaultView;
    let current: HTMLElement | null = field;
    while (current !== null && current !== field.ownerDocument.body) {
      const overflows =
        current.scrollHeight > current.clientHeight + 1 ||
        current.scrollWidth > current.clientWidth + 1;
      const style = fieldView?.getComputedStyle(current);
      const scrolls = /(auto|scroll)/.test(`${style?.overflowY} ${style?.overflowX}`);
      if (overflows && (current === field || scrolls)) return current;
      current = current.parentElement;
    }
    return field;
  };

  const dragFrame = () => {
    if (drag === null) return;
    const { field } = drag;
    const at = fingerInField(field, {
      x: drag.finger.x - drag.grab.x,
      y: drag.finger.y - drag.grab.y,
    });
    const selection = proxy.selection();
    if (at === null || selection === null) return;
    const scroller = scrollerOf(field);
    const rect = scroller.getBoundingClientRect();
    const fieldRect = field.getBoundingClientRect();
    const span = {
      left: Math.max(rect.left, fieldRect.left),
      right: Math.min(rect.right, fieldRect.right),
      top: Math.max(rect.top, fieldRect.top),
      bottom: Math.min(rect.bottom, fieldRect.bottom),
    };
    const dy = autoScrollStep(at.local.y, span.top + 2, span.bottom - 2);
    const dx = autoScrollStep(at.local.x, span.left + 2, span.right - 2);
    if (dy !== 0 && scroller.scrollHeight > scroller.clientHeight) scroller.scrollTop += dy;
    if (dx !== 0 && scroller.scrollWidth > scroller.clientWidth) scroller.scrollLeft += dx;
    const x = Math.max(span.left + 1, Math.min(at.local.x, span.right - 1));
    const y = Math.max(span.top + 1, Math.min(at.local.y, span.bottom - 1));
    const offset = offsetAtPoint(field, x, y);
    if (offset === null) return;
    const next = dragSelection(drag.which, drag.fixed, offset, selection.text.length);
    if (drag.last === null || drag.last.anchor !== next.anchor || drag.last.head !== next.head) {
      drag.last = next;
      proxy.previewSelection(next.anchor, next.head);
    }
  };

  const tick = () => {
    frame = null;
    if (mode === null) return;
    const field = options.field();
    const selection = proxy.selection();
    if (field === null || selection === null || (openedOn !== null && openedOn.node !== field)) {
      close();
      return;
    }
    if (!touching && drag === null) settledFrames += 1;
    if (settledFrames > 1 && drag === null && !proxy.hasFocus()) {
      close();
      return;
    }
    const collapsed = selection.anchor === selection.head;
    if (drag === null) {
      if (mode === "word" && collapsed) {
        close();
        return;
      }
      if (mode === "caret" && openedOn !== null && selectionKey(selection) !== openedOn.key) {
        if (collapsed) {
          close();
          return;
        }
        mode = "word";
      }
    } else dragFrame();
    const measured = measure(field, selection);
    if (measured !== null) boxes = measured;
    let handlesShown = false;
    if (mode === "word" && !collapsed && measured !== null) {
      const startShown = placeHandle("start", measured.start);
      const endShown = placeHandle("end", measured.end);
      handlesShown = startShown || endShown;
    } else if (drag === null) {
      handles.start.element.style.display = "none";
      handles.end.element.style.display = "none";
    }
    const barShown = !barAway && !touching && drag === null && measured !== null;
    if (barShown) {
      const { start, end } = measured!;
      placeBar(
        {
          left: Math.min(start.left, end.left),
          right: Math.max(start.left, end.left),
          top: Math.min(start.top, end.top),
          bottom: Math.max(start.top + start.height, end.top + end.height),
        },
        collapsed,
        selection.text.length > 0 &&
          Math.min(selection.anchor, selection.head) === 0 &&
          Math.max(selection.anchor, selection.head) === selection.text.length,
      );
    } else bar.style.display = "none";
    shown = { bar: barShown, handles: handlesShown };
    schedule();
  };

  const actions = createSelectionActions({
    proxy,
    clipboard,
    execCopy: () => {
      try {
        return doc.execCommand("copy");
      } catch {
        return false;
      }
    },
    notice: (text) => {
      for (const button of buttons.values()) button.style.display = "none";
      message.textContent = text;
      message.style.display = "inline-block";
      barAway = false;
      if (noticeTimer !== null) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        message.style.display = "none";
        for (const button of buttons.values()) button.style.display = "";
        schedule();
      }, 2_500);
    },
  });

  // A press on the bar must not take focus from the proxy (the keyboard would close).
  const keepFocus = (event: Event) => event.preventDefault();
  bar.addEventListener("mousedown", keepFocus);
  bar.addEventListener("click", (event) => {
    const target = (event.target as Element | null)?.closest?.("[data-select-action]");
    const action = target?.getAttribute("data-select-action") as SelectionAction | null;
    if (!event.isTrusted || action === null || action === undefined) return;
    event.preventDefault();
    if (action === "copy") {
      barAway = true;
      void actions.copy();
    } else if (action === "cut") {
      void actions.cut().finally(close);
      close();
    } else if (action === "paste") {
      void actions.paste().then((done) => {
        if (done) close();
      });
    } else {
      void actions.selectAll();
      mode = "word";
      barAway = false;
      openedOn = null;
      const field = options.field();
      if (field !== null) {
        const selection = proxy.selection();
        openedOn = { node: field, key: selection === null ? "" : selectionKey(selection) };
      }
    }
    schedule();
  });

  const onHandleStart = (which: "start" | "end") => (event: TouchEvent) => {
    const touch = event.touches[0];
    const field = options.field();
    const selection = proxy.selection();
    if (!event.isTrusted || touch === undefined || field === null || selection === null) return;
    if (boxes === null || event.touches.length !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    const lo = Math.min(selection.anchor, selection.head);
    const hi = Math.max(selection.anchor, selection.head);
    const box = which === "start" ? boxes.start : boxes.end;
    drag = {
      which,
      from: { anchor: selection.anchor, head: selection.head },
      fixed: which === "start" ? hi : lo,
      grab: { x: touch.clientX - box.left, y: touch.clientY - (box.top + box.height / 2) },
      finger: { x: touch.clientX, y: touch.clientY },
      field,
      last: null,
    };
    schedule();
  };
  const onHandleMove = (event: TouchEvent) => {
    if (drag === null || !event.isTrusted) return;
    const touch = event.touches[0];
    if (touch === undefined) return;
    event.preventDefault();
    drag.finger = { x: touch.clientX, y: touch.clientY };
    dragFrame();
    schedule();
  };
  const onHandleEnd = (event: TouchEvent) => {
    if (drag === null || !event.isTrusted) return;
    event.preventDefault();
    const current = drag;
    if (event.type === "touchend") {
      const touch = event.changedTouches[0];
      if (touch !== undefined) current.finger = { x: touch.clientX, y: touch.clientY };
      dragFrame();
    }
    drag = null;
    barAway = false;
    const next = current.last;
    if (next !== null) apply(current, next);
    openedOn = null;
    schedule();
  };
  /** The dragged selection becomes the page's. */
  const apply = (current: NonNullable<typeof drag>, next: { anchor: number; head: number }) => {
    if (proxy.selectRange(next.anchor, next.head, current.from)) return;
    // Too far to walk with arrows: a Shift+press where the moved end is (in view: the finger is
    // there), as a person extending a selection with the mouse would.
    const box = caretRect(current.field, next.head, doc);
    const map = frameTransform(current.field.ownerDocument, doc);
    if (box === null || map === null || options.shiftPressAt === undefined) return;
    const local = toLocal({ x: box.left, y: box.top + box.height / 2 }, map);
    if (options.shiftPressAt(current.field, { clientX: local.x, clientY: local.y }))
      proxy.selectedByPointer(next.anchor, next.head);
  };
  for (const which of ["start", "end"] as const) {
    const element = handles[which].element;
    element.addEventListener("touchstart", onHandleStart(which), { passive: false });
    element.addEventListener("touchmove", onHandleMove, { passive: false });
    element.addEventListener("touchend", onHandleEnd, { passive: false });
    element.addEventListener("touchcancel", onHandleEnd, { passive: false });
    element.addEventListener("mousedown", keepFocus);
    element.addEventListener("contextmenu", keepFocus);
  }

  return {
    opened(kind) {
      const field = options.field();
      const selection = proxy.selection();
      if (field === null || selection === null) return;
      mode = kind;
      barAway = false;
      settledFrames = 0;
      openedOn = { node: field, key: selectionKey(selection) };
      schedule();
    },
    touched() {
      touching = true;
      if (shown.bar) bar.style.display = "none";
    },
    released() {
      touching = false;
      schedule();
    },
    state: () => ({ mode, ...shown }),
    close,
    dispose() {
      close();
      if (noticeTimer !== null) clearTimeout(noticeTimer);
      bar.remove();
      handles.start.element.remove();
      handles.end.element.remove();
    },
  };
}
