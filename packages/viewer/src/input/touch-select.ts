/**
 * Selecting text with a finger in a replay text field, under single-writer input (proxy-input.ts).
 *
 * The replay's fields never take focus (read-only.ts), so a phone's own long-press selection, its
 * handles and its copy and paste menu never come up in them. Here a long press (or a double tap)
 * on a field selects the word under the finger as the phone would: shown at once (the proxy's
 * prediction), and made on the page with a trusted mouse double click at that point, which places
 * the page's own selection by the page's own word rules (its answer replaces the prediction). The
 * handles and the 剪切 / 复制 / 粘贴 / 全选 bar that follow are selection-ui.ts's.
 *
 * A gesture taken here is not also a tap, drag or scroll: touch.ts and read-only.ts look at the
 * shared claim and leave it alone, so nothing else reaches the page for it.
 */
import type { TabId } from "@mirror/protocol";
import { textFieldOf } from "./read-only";
import { pointerPosition, resolvePointerTarget, type SendInput } from "./pointer";
import type { ProxyInput } from "./proxy-input";

/** A long press lasts this long and moves less than LONG_PRESS_SLOP (as phones count it). */
export const LONG_PRESS_MS = 500;
export const LONG_PRESS_SLOP = 10;
/** A second tap this soon and this near the first is a double tap. */
export const DOUBLE_TAP_MS = 300;
export const DOUBLE_TAP_SLOP = 24;
/** A tap is shorter than this. */
const TAP_MS = 500;

/** One gesture at a time is taken by touch selection; the other touch handlers skip it. */
export interface GestureClaim {
  take(): void;
  taken(): boolean;
  reset(): void;
}

export function createGestureClaim(): GestureClaim {
  let claimed = false;
  return {
    take: () => {
      claimed = true;
    },
    taken: () => claimed,
    reset: () => {
      claimed = false;
    },
  };
}

export type PressResult = "none" | "tap" | "double-tap";

/**
 * Tells a long press, a tap and a double tap apart. Pure: the caller runs the timer
 * (`longPressAt` says when) and calls `fire` when it is due.
 */
export interface PressRecognizer {
  /** A finger went down; the long press is due at the returned time. */
  start(x: number, y: number, at: number): number;
  /** It moved: past the slop it is no long press (nor tap). */
  move(x: number, y: number): void;
  /** The long press timer: true when this is a long press (still down, still). */
  fire(): boolean;
  /** The finger came up. */
  end(x: number, y: number, at: number): PressResult;
  /** A second finger, or the browser took the touch. */
  cancel(): void;
  /** The press under way became a long press. */
  longPressed(): boolean;
}

export function createPressRecognizer(): PressRecognizer {
  let down: { x: number; y: number; at: number; moved: boolean; long: boolean } | null = null;
  let lastTap: { x: number; y: number; at: number } | null = null;
  return {
    start(x, y, at) {
      down = { x, y, at, moved: false, long: false };
      return at + LONG_PRESS_MS;
    },
    move(x, y) {
      if (down !== null && Math.hypot(x - down.x, y - down.y) >= LONG_PRESS_SLOP) down.moved = true;
    },
    fire() {
      if (down === null || down.moved || down.long) return false;
      down.long = true;
      lastTap = null;
      return true;
    },
    end(x, y, at) {
      const press = down;
      down = null;
      if (press === null || press.long) return "none";
      if (press.moved || Math.hypot(x - press.x, y - press.y) >= LONG_PRESS_SLOP) {
        lastTap = null;
        return "none";
      }
      if (at - press.at >= TAP_MS) {
        lastTap = null;
        return "none";
      }
      const previous = lastTap;
      if (
        previous !== null &&
        press.at - previous.at <= DOUBLE_TAP_MS &&
        Math.hypot(x - previous.x, y - previous.y) <= DOUBLE_TAP_SLOP
      ) {
        lastTap = null;
        return "double-tap";
      }
      lastTap = { x, y, at };
      return "tap";
    },
    cancel() {
      down = null;
      lastTap = null;
    },
    longPressed: () => down?.long === true,
  };
}

/** What touch selection shows after selecting: selection-ui.ts. */
export interface TouchSelectionUi {
  /** A long press or double tap selected (or, on no word, placed the caret): show the bar. */
  opened(kind: "word" | "caret"): void;
  /** A finger went down in the replay: the bar steps aside until the gesture ends. */
  touched(): void;
  /** That gesture ended. */
  released(): void;
}

export interface TouchSelectOptions {
  doc: Document;
  rootDoc: Document;
  tab: TabId;
  getNodeId(node: Node): number;
  send: SendInput;
  /** Proxy mode is on now. */
  active(): boolean;
  /** Touch selection is on (a phone; proxy mode). */
  enabled(): boolean;
  proxy: Pick<ProxyInput, "flush" | "pressed" | "pointer" | "selection">;
  claim: GestureClaim;
  ui?: TouchSelectionUi;
  /** A light haptic tick where the device has one (Android: navigator.vibrate). */
  haptic?(): void;
  now?(): number;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
}

export function attachTouchSelect(options: TouchSelectOptions): () => void {
  const { doc } = options;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as number));
  const recognizer = createPressRecognizer();
  let timer: unknown = null;
  let pressed: { field: Element; x: number; y: number } | null = null;
  /** The field of the last tap, which a double tap must be in too. */
  let tapped: Element | null = null;
  /** A touch gesture is under way (or just ended): the replay's own selection stays out. */
  let touching = false;
  let lastTouchEnd = -Infinity;
  const now = options.now ?? (() => doc.defaultView?.performance.now() ?? Date.now());

  const stopTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  /**
   * The word at a point, as a double click there makes it on the page: predicted at once (the
   * proxy's own press prediction), sent as trusted mouse input.
   */
  const selectWordAt = (field: Element, clientX: number, clientY: number) => {
    const target = resolvePointerTarget(field, options.getNodeId);
    if (target === null) return;
    options.proxy.flush();
    options.proxy.pressed(field);
    const position = pointerPosition({ clientX, clientY }, target, doc, options.rootDoc);
    const ptr = (kind: "move" | "down" | "up", clicks?: 1 | 2) =>
      options.send({
        t: "ptr",
        tab: options.tab,
        kind,
        ...position,
        ...(kind === "move" ? {} : { button: 0 as const, clicks }),
        buttons: kind === "down" ? 1 : 0,
        mods: 0,
      });
    const press = { clientX, clientY, detail: 2, shift: false };
    ptr("move");
    ptr("down", 1);
    ptr("up", 1);
    options.proxy.pointer(field, { ...press, phase: "down" });
    ptr("down", 2);
    options.proxy.pointer(field, { ...press, phase: "up" });
    ptr("up", 2);
    const selection = options.proxy.selection();
    options.ui?.opened(
      selection !== null && selection.anchor !== selection.head ? "word" : "caret",
    );
  };

  const onTouchStart = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    options.claim.reset();
    stopTimer();
    touching = true;
    options.ui?.touched();
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch === undefined) {
      recognizer.cancel();
      pressed = null;
      return;
    }
    const field =
      options.active() && options.enabled() ? textFieldOf(touch.target ?? event.target) : null;
    if (field === null) {
      recognizer.cancel();
      pressed = null;
      tapped = null;
      return;
    }
    pressed = { field, x: touch.clientX, y: touch.clientY };
    const due = recognizer.start(touch.clientX, touch.clientY, event.timeStamp);
    timer = setTimer(
      () => {
        timer = null;
        const current = pressed;
        if (current === null || !options.active() || !recognizer.fire()) return;
        options.claim.take();
        options.haptic?.();
        selectWordAt(current.field, current.x, current.y);
      },
      Math.max(0, due - event.timeStamp),
    );
  };
  const onTouchMove = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    const touch = event.touches[0];
    if (touch !== undefined) recognizer.move(touch.clientX, touch.clientY);
    if (!recognizer.longPressed() && timer !== null && pressed !== null && touch !== undefined) {
      if (Math.hypot(touch.clientX - pressed.x, touch.clientY - pressed.y) >= LONG_PRESS_SLOP)
        stopTimer();
    }
    // A finger held after its long press does not scroll the page under the selection.
    if (options.claim.taken() && event.cancelable) event.preventDefault();
  };
  const onTouchEnd = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    stopTimer();
    touching = false;
    lastTouchEnd = now();
    const touch = event.changedTouches[0];
    const current = pressed;
    pressed = null;
    if (touch === undefined || current === null) {
      recognizer.cancel();
      options.ui?.released();
      return;
    }
    const result = recognizer.end(touch.clientX, touch.clientY, event.timeStamp);
    const first = tapped;
    tapped = result === "tap" ? current.field : null;
    if (
      result === "double-tap" &&
      first === current.field &&
      options.active() &&
      options.enabled()
    ) {
      options.claim.take();
      selectWordAt(current.field, touch.clientX, touch.clientY);
    }
    // No compatibility mouse events or click for a gesture taken here (read-only.ts still
    // focuses the proxy in this same touchend, which a phone needs to open its keyboard).
    if (options.claim.taken() && event.cancelable) event.preventDefault();
    options.ui?.released();
  };
  const onTouchCancel = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    stopTimer();
    touching = false;
    recognizer.cancel();
    pressed = null;
    options.ui?.released();
  };
  /** Android's long-press menu and the replay's own word selection, in a field taken here. */
  const recentTouch = () => touching || now() - lastTouchEnd < 1_000;
  const onContextMenu = (event: Event) => {
    if (!options.active() || !options.enabled() || !recentTouch()) return;
    if (textFieldOf(event.target) !== null) event.preventDefault();
  };
  const onSelectStart = (event: Event) => {
    if (!options.active() || !options.enabled() || !recentTouch()) return;
    if (textFieldOf(event.target) !== null) event.preventDefault();
  };
  const listen = { capture: true, passive: false } as const;
  doc.addEventListener("touchstart", onTouchStart, listen);
  doc.addEventListener("touchmove", onTouchMove, listen);
  doc.addEventListener("touchend", onTouchEnd, listen);
  doc.addEventListener("touchcancel", onTouchCancel, listen);
  doc.addEventListener("contextmenu", onContextMenu, true);
  doc.addEventListener("selectstart", onSelectStart, true);
  return () => {
    stopTimer();
    doc.removeEventListener("touchstart", onTouchStart, true);
    doc.removeEventListener("touchmove", onTouchMove, true);
    doc.removeEventListener("touchend", onTouchEnd, true);
    doc.removeEventListener("touchcancel", onTouchCancel, true);
    doc.removeEventListener("contextmenu", onContextMenu, true);
    doc.removeEventListener("selectstart", onSelectStart, true);
  };
}
