/**
 * The values of controls: what the person sets in one the browser edits itself (a select, a number,
 * a date, a colour, a slider) goes to the page whole. Text fields are hybrid input's alone
 * (hybrid-input.ts): their text never goes out from here.
 *
 * Native controls in the inert mirror still perform local default actions. A trusted `change`
 * therefore has to reconcile the authoritative page explicitly. The keys typed into a number or a
 * date went to the page as keys already: a clock shared with key capture (keys.ts) keeps them out of
 * this lane, while an edit without a key (a soft keyboard, a paste, a spinner) falls back to it.
 */
import type { TabId } from "@mirror/protocol";
import { createForwardedInputClock, type ForwardedInputClock } from "./forwarded";
import { isValueControl, isValueEchoField, type EditableFocus } from "./keys";
import { isElement, resolvePointerTarget, type SendInput } from "./pointer";

const TYPING_WINDOW_MS = 1_000;
const ORPHAN_WINDOW_MS = 150;
const DEFAULT_COMPOSING_FLUSH_MS = 500;

export interface ChangeCaptureOptions {
  doc: Document;
  tab: TabId;
  getNodeId(node: Node): number;
  send: SendInput;
  forwardedClock?: ForwardedInputClock;
  now?: () => number;
  composingFlushMs?: number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  onEditableInput?(focus: EditableFocus): void;
}

type ValueControl = HTMLInputElement | HTMLSelectElement;

export function attachChangeCapture(options: ChangeCaptureOptions): {
  dispose(): void;
  flush(target: Element, complete?: boolean): void;
} {
  const now = options.now ?? Date.now;
  const composingFlushMs = options.composingFlushMs ?? DEFAULT_COMPOSING_FLUSH_MS;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const forwardedClock = options.forwardedClock ?? createForwardedInputClock();
  const valueClock = createForwardedInputClock();
  const lastValues = new WeakMap<ValueControl, string>();
  /**
   * Controls the person typed into since their value last went out (keys sent as keys, a composition
   * not committed yet): what a press must commit first.
   */
  const editedValues = new WeakSet<ValueControl>();
  const composingNodes = new Set<number>();
  const composeFlushTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const resolveControl = (target: EventTarget | null) => {
    if (!isElement(target) || !isValueControl(target)) return null;
    const resolved = resolvePointerTarget(target, options.getNodeId);
    // Unlike pointer fallback, the agent value command must address the control itself.
    return resolved?.element === target ? { control: target, nodeId: resolved.nodeId } : null;
  };

  const sendValue = (control: ValueControl, nodeId: number, commit = false) => {
    const message: Extract<Parameters<SendInput>[0], { t: "value" }> = {
      t: "value",
      tab: options.tab,
      nodeId,
      value: control.value,
      ...(commit ? {} : { commit: false }),
    };
    if (control.tagName.toLowerCase() === "input") {
      const type = control.type.toLowerCase();
      if (type === "checkbox" || type === "radio")
        message.checked = (control as HTMLInputElement).checked;
    } else if ((control as HTMLSelectElement).multiple) {
      message.values = Array.from((control as HTMLSelectElement).options)
        .filter((option) => option.selected)
        .map((option) => option.value);
    }
    options.send(message);
    editedValues.delete(control);
    valueClock.mark(nodeId, now());
    lastValues.set(control, control.value);
    // Only raw key/text forwarding may suppress its matching native input event.
    // A value update has no future native input to consume: marking this clock
    // would drop the next soft-keyboard edits in a fast typing burst.
  };

  const cancelComposeFlush = (nodeId: number) => {
    const timer = composeFlushTimers.get(nodeId);
    if (timer === undefined) return;
    cancel(timer);
    composeFlushTimers.delete(nodeId);
  };

  const armComposeFlush = (control: ValueControl, nodeId: number) => {
    cancelComposeFlush(nodeId);
    const timer = schedule(() => {
      composeFlushTimers.delete(nodeId);
      composingNodes.delete(nodeId);
      sendValue(control, nodeId);
    }, composingFlushMs);
    composeFlushTimers.set(nodeId, timer);
  };

  const onInput = (event: Event) => {
    if (!event.isTrusted) return;
    const resolved = resolveControl(event.target);
    if (resolved === null || !isValueEchoField(resolved.control)) return;
    editedValues.add(resolved.control);
    options.onEditableInput?.({ element: resolved.control, nodeId: resolved.nodeId });
    const isComposing = (event as InputEvent).isComposing;
    if (composingNodes.has(resolved.nodeId) && !isComposing) {
      composingNodes.delete(resolved.nodeId);
      cancelComposeFlush(resolved.nodeId);
    }
    if (isComposing) {
      composingNodes.add(resolved.nodeId);
      armComposeFlush(resolved.control, resolved.nodeId);
      return;
    }
    const lastForwardedAt = forwardedClock.get(resolved.nodeId);
    if (lastForwardedAt !== undefined && now() - lastForwardedAt < ORPHAN_WINDOW_MS) return;
    const lastValueAt = valueClock.get(resolved.nodeId);
    if (
      lastValueAt !== undefined &&
      now() - lastValueAt < ORPHAN_WINDOW_MS &&
      lastValues.get(resolved.control) === resolved.control.value
    )
      return;
    sendValue(resolved.control, resolved.nodeId);
  };

  const onChange = (event: Event) => {
    if (!event.isTrusted) return;
    const resolved = resolveControl(event.target);
    if (resolved === null) return;
    const lastForwardedAt = forwardedClock.get(resolved.nodeId);
    if (
      isValueEchoField(resolved.control) &&
      lastForwardedAt !== undefined &&
      now() - lastForwardedAt < TYPING_WINDOW_MS
    ) {
      return;
    }
    sendValue(resolved.control, resolved.nodeId, true);
  };

  const onCompositionStart = (event: CompositionEvent) => {
    if (!event.isTrusted) return;
    const resolved = resolveControl(event.target);
    if (resolved === null || !isValueEchoField(resolved.control)) return;
    composingNodes.add(resolved.nodeId);
    armComposeFlush(resolved.control, resolved.nodeId);
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    if (!event.isTrusted) return;
    const resolved = resolveControl(event.target);
    if (resolved === null || !isValueEchoField(resolved.control)) return;
    composingNodes.delete(resolved.nodeId);
    cancelComposeFlush(resolved.nodeId);
    sendValue(resolved.control, resolved.nodeId);
  };

  const flush = (target: Element, complete = false) => {
    const resolved = resolveControl(target);
    if (
      resolved === null ||
      (!composingNodes.has(resolved.nodeId) && !(complete && editedValues.has(resolved.control)))
    )
      return;
    composingNodes.delete(resolved.nodeId);
    cancelComposeFlush(resolved.nodeId);
    sendValue(resolved.control, resolved.nodeId);
  };

  options.doc.addEventListener("input", onInput, true);
  options.doc.addEventListener("change", onChange, true);
  options.doc.addEventListener("compositionstart", onCompositionStart, true);
  options.doc.addEventListener("compositionend", onCompositionEnd, true);
  const dispose = () => {
    options.doc.removeEventListener("input", onInput, true);
    options.doc.removeEventListener("change", onChange, true);
    options.doc.removeEventListener("compositionstart", onCompositionStart, true);
    options.doc.removeEventListener("compositionend", onCompositionEnd, true);
    composingNodes.clear();
    for (const timer of composeFlushTimers.values()) cancel(timer);
    composeFlushTimers.clear();
  };
  return { dispose, flush };
}
