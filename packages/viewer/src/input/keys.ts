/**
 * Keyboard capture and forwarding.
 *
 * keydown/keyup -> `key` msgs with CDP mods encoding (protocol Mod). Native text controls keep
 * editing and caret defaults; browser/page shortcuts that escape the field are contained.
 * Value-control paste is synchronized by change capture. Contenteditable paste and
 * composition commits are forwarded as text.
 */
import {
  expectHead,
  Mod,
  editHash,
  editableText,
  normalizeEditableText,
  type EditExpect,
  type TabId,
} from "@mirror/protocol";
import { createForwardedInputClock, type ForwardedInputClock } from "./forwarded";
import { isElement, type SendInput } from "./pointer";
import { eventMods, isPasteShortcut, keyEventMessage, sendKeyPress } from "./encode";
import { isPasswordField } from "./password";

export interface EditableFocus {
  element: HTMLInputElement | HTMLTextAreaElement | HTMLElement;
  nodeId: number;
  /** rrweb ids already present below an editing host, captured before native editing reshapes it. */
  subtreeNodeIds?: ReadonlySet<number>;
}

export interface KeyCaptureOptions {
  doc: Document;
  /** Root of the replay document set, used to resolve focus through iframe boundaries. */
  focusRoot?: Document;
  tab: TabId;
  getNodeId(node: Node): number;
  send: SendInput;
  forwardedClock?: ForwardedInputClock;
  now?: () => number;
  flushComposing?(target: Element, complete?: boolean): void;
  /** Native contenteditable input is sent as complete text by change capture. */
  committedContenteditable?: boolean;
  /**
   * Files pasted without accompanying text (screenshots, copied images). They must reach the
   * remote page as attachments; a native paste would only insert them into the local mirror.
   */
  onPasteFiles?(files: File[]): void;
  onEditableFocus?(focus: EditableFocus | null): void;
  onKeyDown?(event: KeyboardEvent, focus: EditableFocus | null): void;
  /**
   * A key pressed outside any mirror field, before it is forwarded raw. True when focus was moved
   * to where the remote page types (see focus-follow.ts), so the key lands there instead.
   */
  routeTyping?(event: KeyboardEvent): boolean;
  /**
   * Text fields someone else edits (hybrid input, hybrid-input.ts): their keys, text, IME and
   * paste are left alone here.
   */
  owns?(target: EventTarget | null): boolean;
}

/** Explicitly local browser/mirror shortcuts. They never reach the remote page. */
export const LOCAL_SHORTCUTS = new Set(["c", "f"]);

export function isLocalShortcut(
  event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey">,
): boolean {
  return (
    !event.altKey &&
    (event.ctrlKey || event.metaKey) &&
    LOCAL_SHORTCUTS.has(event.key.toLowerCase())
  );
}

export function isTextEditable(
  element: Element | null,
): element is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
  if (element === null) return false;
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea") {
    const textarea = element as HTMLTextAreaElement;
    return !textarea.disabled && !textarea.readOnly;
  }
  if (tag === "input") {
    const input = element as HTMLInputElement;
    return (
      !input.disabled && !input.readOnly && !NON_TEXT_INPUT_TYPES.has(input.type.toLowerCase())
    );
  }
  return isContenteditableEchoField(element);
}

export function isValueEchoField(
  element: Element,
): element is HTMLInputElement | HTMLTextAreaElement {
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea") return true;
  if (tag !== "input") return false;
  const type = (element as HTMLInputElement).type.toLowerCase();
  return type !== "checkbox" && type !== "radio" && type !== "button" && type !== "submit";
}

export function isContenteditableEchoField(element: Element): element is HTMLElement {
  return (element as HTMLElement).isContentEditable;
}

export function isEchoField(element: Element): element is HTMLElement {
  return isValueEchoField(element) || isContenteditableEchoField(element);
}

const NATIVE_EDITING_KEYS = new Set([
  "Backspace",
  "Delete",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
const NATIVE_EDITING_SHORTCUTS = new Set(["a", "x", "z", "y", "v"]);
const FUNCTION_KEY = /^F(?:[1-9]|1\d|2[0-4])$/;
const NATIVE_TEXT_DUPLICATE_WINDOW_MS = 150;

/** True only when a key default could leave the mirrored field or invoke viewer-browser UI. */
export function shouldPreventEchoFieldDefault(
  event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey">,
): boolean {
  if (event.key === "Escape" || FUNCTION_KEY.test(event.key)) return true;
  if (NATIVE_EDITING_KEYS.has(event.key)) return false;
  if (event.key === "Enter") {
    // LOAD-BEARING: F1's capture-phase submit containment kills input implicit form submission.
    return false;
  }
  if (event.key === "Tab") return event.altKey || event.ctrlKey || event.metaKey;
  if (event.ctrlKey || event.metaKey) {
    if (NATIVE_EDITING_SHORTCUTS.has(event.key.toLowerCase()) && !event.altKey) return false;
    // AltGraph is commonly reported as Ctrl+Alt; a produced character must keep its native edit.
    if (event.altKey && event.key.length === 1) return false;
    return true;
  }
  if (event.key.length === 1 || event.key === "Dead" || event.key === "Process") return false;
  return true;
}

export function attachKeyCapture(options: KeyCaptureOptions): () => void {
  const now = options.now ?? Date.now;
  const forwardedClock = options.forwardedClock ?? createForwardedInputClock();
  let focused: EditableFocus | null = null;
  // Enter says what the field showed when it went down, for the gateway's submit guard; the
  // socket drops it again for a gateway without input acks.
  const send: SendInput = (message) => {
    if (message.t !== "key" || message.kind !== "down" || message.key !== "Enter")
      return options.send(message);
    const active = deepActiveElement(options.focusRoot ?? options.doc);
    const expect = active === null ? null : editExpect(active, options.getNodeId);
    options.send(expect === null ? message : { ...message, expect });
  };
  let enterDown = false;
  interface CompositionState {
    target: HTMLElement;
    active: boolean;
    committedText: string | null;
    awaitingFinalInput: boolean;
    trustedSession: boolean;
    trustedPreedit: string | null;
  }
  let composition: CompositionState | null = null;
  const newComposition = (target: HTMLElement, trustedSession: boolean): CompositionState => ({
    target,
    active: trustedSession,
    committedText: null,
    awaitingFinalInput: false,
    trustedSession,
    trustedPreedit: null,
  });
  const composingKeyUps = new Set<string>();
  /**
   * Some Android keyboards (Sogou, Baidu) send Enter's keydown as the IME placeholder (229) and
   * only the keyup names Enter. A single-line field gets no line-break beforeinput, and the local
   * submit is contained, so 「前往」 did nothing. Such a keyup sends Enter, unless a composition
   * ended since that keydown: then Enter only confirmed the IME's text, as on a desktop IME.
   */
  let placeholderDown: { composed: boolean } | null = null;
  const sendEnter = (target: Element, mods: number) => {
    options.flushComposing?.(target, true);
    sendKeyPress(send, options.tab, "Enter", "Enter", mods);
  };
  const editingHost = (target: EventTarget | null): HTMLElement | null => {
    if (!isElement(target) || !isContenteditableEchoField(target)) return null;
    let host = target;
    while (host.parentElement !== null && isContenteditableEchoField(host.parentElement)) {
      host = host.parentElement;
    }
    return host;
  };
  const commitComposition = (target: HTMLElement, insert: string, fromInput = false) => {
    if (composition?.target !== target) {
      composition = newComposition(target, false);
    }
    if (composition.committedText !== null || insert.length === 0) return;
    composition.committedText = insert;
    composition.awaitingFinalInput = !fromInput;
    send({ t: "text", tab: options.tab, insert });
    forwardedClock.mark(nearestNodeId(target, options.getNodeId), now());
  };
  const notifyFocus = () => {
    const active = deepActiveElement(options.focusRoot ?? options.doc);
    if (!isTextEditable(active)) {
      focused = null;
      options.onEditableFocus?.(null);
      return;
    }
    focused = {
      element: active,
      nodeId: nearestNodeId(active, options.getNodeId),
      subtreeNodeIds: isContenteditableEchoField(active)
        ? collectSubtreeNodeIds(active, options.getNodeId)
        : undefined,
    };
    options.onEditableFocus?.(focused);
  };
  const onFocusIn = () => notifyFocus();
  const onFocusOut = (event: FocusEvent) => {
    const target = isElement(event.target) ? event.target : focused?.element;
    if (target !== undefined) options.flushComposing?.(target);
    queueMicrotask(notifyFocus);
  };
  const owned = (event: Event) => options.owns?.(event.target) === true;
  const onKey = (event: KeyboardEvent, kind: "down" | "up") => {
    if (!event.isTrusted || owned(event)) return;
    const keyId = event.code || event.key;
    if (
      kind === "up" &&
      event.key === "Enter" &&
      !event.isComposing &&
      placeholderDown !== null &&
      !enterDown
    ) {
      const pending = placeholderDown;
      placeholderDown = null;
      if (!pending.composed && isElement(event.target) && isSingleLineField(event.target)) {
        composingKeyUps.delete(keyId);
        sendEnter(event.target, eventMods(event));
        return;
      }
    }
    if (kind === "up" && composingKeyUps.delete(keyId)) return;
    const host = editingHost(event.target);
    // Before the IME placeholder bail-out: a Process key here means an IME is starting with no
    // field to compose in. Moving focus now lets the composition, or the letter, land in one.
    if (
      kind === "down" &&
      !event.isComposing &&
      !(isElement(event.target) && isTextEditable(event.target)) &&
      options.routeTyping?.(event) === true
    ) {
      composingKeyUps.add(keyId);
      return;
    }
    if (
      event.isComposing ||
      event.key === "Process" ||
      event.keyCode === 229 ||
      event.which === 229 ||
      (composition?.active && composition.target === host)
    ) {
      if (kind === "down") {
        composingKeyUps.add(keyId);
        placeholderDown =
          event.isComposing || composition?.active ? { composed: true } : { composed: false };
      }
      // IME placeholders do not type remotely. Do not let an earlier raw key suppress the
      // eventual native commit when a browser omits compositionstart/compositionend.
      if (isElement(event.target)) {
        forwardedClock.forget(nearestNodeId(event.target, options.getNodeId));
      }
      return;
    }
    if (isLocalShortcut(event)) return;
    if (
      ((host !== null && options.committedContenteditable) ||
        (isElement(event.target) && isPasswordField(event.target))) &&
      ((event.key.length === 1 &&
        ((!event.ctrlKey && !event.metaKey) ||
          event.altKey ||
          NATIVE_EDITING_SHORTCUTS.has(event.key.toLowerCase()))) ||
        event.key === "Backspace" ||
        event.key === "Delete" ||
        (host !== null && event.key === "Enter" && event.shiftKey))
    ) {
      if (event.key === "Enter") enterDown = false;
      if (kind === "down") options.onKeyDown?.(event, focused);
      if (shouldPreventEchoFieldDefault(event)) event.preventDefault();
      return;
    }
    if (kind === "down") {
      placeholderDown = null;
      composingKeyUps.delete(keyId);
      if (composition !== null && !composition.active) composition = null;
    }
    if (event.key === "Enter") enterDown = kind === "down";
    // The paste event carries this client's clipboard. Never send an OS paste shortcut to B.
    if (isPasteShortcut(event)) return;
    if (kind === "down") options.onKeyDown?.(event, focused);
    const target = isElement(event.target) ? event.target : focused?.element;
    if (kind === "down" && event.key === "Enter" && target !== undefined && isEchoField(target)) {
      options.flushComposing?.(target, true);
    }
    send(keyEventMessage(options.tab, kind, event));
    // A key that types nothing on the remote (mobile soft-keyboard "Unidentified"/keyCode-229
    // placeholders resolve to text "" -> no-op dispatch) must NOT poison the forwarded-key clock;
    // otherwise it suppresses change.ts's value-sync — the ONLY lane that carries mobile text to
    // the remote — for every keystroke, so nothing ever reaches the field. Real character keys
    // (event.key.length === 1) and true-IME keys (isComposing, bailed above) are unaffected.
    if (
      kind === "down" &&
      target !== undefined &&
      isEchoField(target) &&
      event.key !== "Unidentified"
    ) {
      forwardedClock.mark(nearestNodeId(target, options.getNodeId), now());
    }
    if (target === undefined || !isEchoField(target) || shouldPreventEchoFieldDefault(event)) {
      event.preventDefault();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => onKey(event, "down");
  const onKeyUp = (event: KeyboardEvent) => onKey(event, "up");
  const onBeforeInput = (event: InputEvent) => {
    if (owned(event)) return;
    if (
      options.committedContenteditable &&
      editingHost(event.target) !== null &&
      event.inputType === "insertLineBreak"
    )
      return;
    if (
      !event.isTrusted ||
      event.isComposing ||
      (composition?.active && composition.target === editingHost(event.target)) ||
      (event.inputType !== "insertLineBreak" && event.inputType !== "insertParagraph") ||
      !isElement(event.target) ||
      !isEchoField(event.target)
    ) {
      return;
    }
    event.preventDefault();
    if (enterDown) return;
    options.flushComposing?.(event.target, true);
    const mods = eventMods(event as InputEvent & KeyboardEvent);
    // A soft keyboard's Enter that came without a key event is still the Enter that sends.
    options.onKeyDown?.(
      { key: "Enter", shiftKey: (mods & Mod.Shift) !== 0, isComposing: false } as KeyboardEvent,
      focused,
    );
    sendKeyPress(send, options.tab, "Enter", "Enter", mods);
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!event.isTrusted || owned(event)) return;
    const files = options.onPasteFiles === undefined ? [] : pastedFiles(event.clipboardData);
    if (files.length > 0) {
      options.onPasteFiles?.(files);
      const text = event.clipboardData?.getData("text/plain") ?? "";
      const host = options.committedContenteditable ? editingHost(event.target) : null;
      if (text === "" || host !== null) {
        // A native paste would put the image into the local mirror only. Keep the text part on
        // the committed-text path by inserting it as plain text, which change capture forwards.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (
          text !== "" &&
          host !== null &&
          !host.ownerDocument.execCommand("insertText", false, text)
        )
          send({ t: "text", tab: options.tab, insert: text });
        return;
      }
      // Value fields and non-editable targets take only the text below.
    }
    if (options.committedContenteditable && editingHost(event.target) !== null) return;
    const target = isElement(event.target) ? event.target : focused?.element;
    if (target !== undefined && isValueEchoField(target)) {
      // The native input event carries the complete post-paste value, including
      // local selection replacement. It must not be suppressed by an earlier key.
      forwardedClock.forget(nearestNodeId(target, options.getNodeId));
      return;
    }
    const insert = event.clipboardData?.getData("text/plain");
    if (insert === undefined) return;
    send({ t: "text", tab: options.tab, insert });
    if (target !== undefined && isEchoField(target)) {
      forwardedClock.mark(nearestNodeId(target, options.getNodeId), now());
    } else {
      event.preventDefault();
    }
  };
  const onCompositionStart = (event: CompositionEvent) => {
    if (owned(event)) return;
    if (placeholderDown !== null) placeholderDown.composed = true;
    if (!event.isTrusted) return;
    const target = editingHost(event.target);
    if (target === null) return;
    composition = newComposition(target, true);
    forwardedClock.forget(nearestNodeId(target, options.getNodeId));
  };
  const onCompositionUpdate = (event: CompositionEvent) => {
    if (!event.isTrusted || owned(event)) return;
    const target = editingHost(event.target);
    if (composition?.target !== target || !composition.trustedSession || !composition.active)
      return;
    composition.trustedPreedit = event.data;
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    if (owned(event)) return;
    if (placeholderDown !== null) placeholderDown.composed = true;
    const target = editingHost(event.target);
    if (target === null) return;
    let insert = event.data;
    if (!event.isTrusted) {
      // Chromium can expose an untrusted compositionend after trusted native IME input.
      // Only the same session's exact trusted preedit may authorize this compatibility path.
      if (composition?.target !== target || !composition.trustedSession) return;
      if (
        insert !== "" &&
        (composition.trustedPreedit === null || insert !== composition.trustedPreedit)
      ) {
        return;
      }
      insert = composition.trustedPreedit ?? "";
      if (event.data === "") insert = "";
    }
    if (insert === "") {
      if (composition?.target === target) composition = null;
      return;
    }
    if (options.committedContenteditable) {
      if (!event.isTrusted) options.flushComposing?.(target, true);
      composition = null;
      return;
    }
    if (composition?.target === target) composition.active = false;
    commitComposition(target, insert);
  };
  const onInput = (event: Event) => {
    const input = event as InputEvent;
    if (!input.isTrusted || owned(event)) return;
    if (options.committedContenteditable && editingHost(input.target) !== null) {
      if (!input.isComposing) composition = null;
      return;
    }
    const target = editingHost(input.target);
    if (target === null) return;
    if (input.isComposing && input.inputType !== "insertFromComposition") {
      if (
        composition?.target !== target ||
        (composition.committedText !== null &&
          (!composition.awaitingFinalInput || input.data !== composition.committedText))
      ) {
        composition = newComposition(target, true);
      }
      if (composition.committedText === null) {
        composition.active = true;
        composition.trustedSession = true;
        if (typeof input.data === "string") composition.trustedPreedit = input.data;
      }
      return;
    }
    if (input.inputType !== "insertFromComposition" && input.inputType !== "insertText") return;
    if (typeof input.data !== "string" || input.data.length === 0) return;
    const sameComposition = composition?.target === target;
    if (composition?.target === target && composition.committedText !== null) {
      if (composition.awaitingFinalInput && input.data === composition.committedText) {
        composition.awaitingFinalInput = false;
        return;
      }
      // A later native insertion has no raw key to clear the previous composition state.
      // Its different text is a new edit, even within the raw-key duplicate window.
      composition = null;
      forwardedClock.forget(nearestNodeId(target, options.getNodeId));
      send({ t: "text", tab: options.tab, insert: input.data });
      return;
    }
    if (!sameComposition && input.inputType !== "insertFromComposition") {
      const forwardedAt = forwardedClock.get(nearestNodeId(target, options.getNodeId));
      if (forwardedAt !== undefined && now() - forwardedAt < NATIVE_TEXT_DUPLICATE_WINDOW_MS)
        return;
      // Soft keyboards can insert native text without any composition or usable raw key.
      // This is a complete input event, so it must not suppress the next native text event.
      send({ t: "text", tab: options.tab, insert: input.data });
      return;
    }
    // Some IMEs expose the final input before compositionend, or omit compositionend entirely.
    // Share its commit latch with compositionend so either ordering sends the text exactly once.
    commitComposition(target, input.data, true);
    if (composition !== null) composition.active = false;
  };

  options.doc.addEventListener("focusin", onFocusIn, true);
  options.doc.addEventListener("focusout", onFocusOut, true);
  options.doc.addEventListener("keydown", onKeyDown, true);
  options.doc.addEventListener("keyup", onKeyUp, true);
  options.doc.addEventListener("beforeinput", onBeforeInput, true);
  options.doc.addEventListener("paste", onPaste, true);
  options.doc.addEventListener("compositionstart", onCompositionStart, true);
  options.doc.addEventListener("compositionupdate", onCompositionUpdate, true);
  options.doc.addEventListener("compositionend", onCompositionEnd, true);
  options.doc.addEventListener("input", onInput, true);
  notifyFocus();
  return () => {
    options.doc.removeEventListener("focusin", onFocusIn, true);
    options.doc.removeEventListener("focusout", onFocusOut, true);
    options.doc.removeEventListener("keydown", onKeyDown, true);
    options.doc.removeEventListener("keyup", onKeyUp, true);
    options.doc.removeEventListener("beforeinput", onBeforeInput, true);
    options.doc.removeEventListener("paste", onPaste, true);
    options.doc.removeEventListener("compositionstart", onCompositionStart, true);
    options.doc.removeEventListener("compositionupdate", onCompositionUpdate, true);
    options.doc.removeEventListener("compositionend", onCompositionEnd, true);
    options.doc.removeEventListener("input", onInput, true);
    composition = null;
    composingKeyUps.clear();
  };
}

const TYPED_INPUT_TYPES = new Set(["text", "email", "password", "search", "tel", "url", "number"]);

/**
 * Turn off this device's keyboard corrections in a mirrored single-line field. The remote page
 * runs in a desktop browser and never needed to: a site that leaves them on (or omits them) got,
 * from a phone, an auto-capitalised first letter, an autocorrected word or a suggestion's trailing
 * space in an email or password. A textarea or editing host is prose and keeps them.
 */
export function quietKeyboardCorrections(target: EventTarget | null): void {
  if (!isElement(target) || target.tagName.toLowerCase() !== "input") return;
  const input = target as HTMLInputElement;
  const type = (input.getAttribute("type") ?? "text").toLowerCase();
  if (!TYPED_INPUT_TYPES.has(type) && !isPasswordField(input)) return;
  if (input.getAttribute("autocapitalize") !== "off") input.setAttribute("autocapitalize", "off");
  if (input.getAttribute("autocorrect") !== "off") input.setAttribute("autocorrect", "off");
  if (input.getAttribute("spellcheck") !== "false") input.setAttribute("spellcheck", "false");
}

/**
 * What a mirror field shows, as the submit guard compares it with the page's field: its rrweb id
 * (the editing host's, for rich editors), the length and editHash of its normalized text, and the
 * hash of all but its last expectTail(len) code units. A password shows a mask here, not its text:
 * its hash is "", which the guard skips. Null outside a text field.
 */
export function editExpect(element: Element, getNodeId: (node: Node) => number): EditExpect | null {
  let field: HTMLElement;
  let raw: string;
  if (isValueEchoField(element)) {
    field = element;
    raw = typeof element.value === "string" ? element.value : "";
  } else if (isContenteditableEchoField(element)) {
    field = element;
    while (field.parentElement !== null && isContenteditableEchoField(field.parentElement))
      field = field.parentElement;
    raw = editableText(field);
  } else return null;
  const node = getNodeId(field);
  if (node < 0) return null;
  if (isPasswordField(field)) return { node, len: raw.length, hash: "", head: "" };
  const text = normalizeEditableText(raw);
  return {
    node,
    len: text.length,
    hash: editHash(text),
    head: expectHead(text),
  };
}

/** An input that submits on Enter instead of taking a line break. */
function isSingleLineField(element: Element): boolean {
  return element.tagName.toLowerCase() === "input" && isTextEditable(element);
}

/** Return the real focused element, descending through same-origin active iframe elements. */
export function deepActiveElement(root: Document): Element | null {
  let doc = root;
  let active: Element | null = null;
  const visited = new Set<Document>();
  while (!visited.has(doc)) {
    visited.add(doc);
    active = doc.activeElement;
    if (active === null || active.tagName.toLowerCase() !== "iframe") break;
    try {
      const child = (active as HTMLIFrameElement).contentDocument;
      if (child === null) break;
      doc = child;
    } catch {
      break;
    }
  }
  return active;
}

function nearestNodeId(element: Element, getNodeId: (node: Node) => number): number {
  let current: Element | null = element;
  while (current !== null) {
    const id = getNodeId(current);
    if (id >= 0) return id;
    current = current.parentElement;
  }
  return -1;
}

/** Capture ids before a contenteditable default can replace its text-node subtree. */
export function collectSubtreeNodeIds(
  element: Element,
  getNodeId: (node: Node) => number,
): ReadonlySet<number> {
  const ids = new Set<number>();
  const pending: Node[] = [element];
  while (pending.length > 0) {
    const node = pending.pop()!;
    const id = getNodeId(node);
    if (id >= 0) ids.add(id);
    pending.push(...Array.from(node.childNodes));
  }
  return ids;
}

/**
 * Inputs that are not text fields here: buttons and boxes, and the ones a browser edits with its
 * own picker or spinner (a date, a time, a number, a colour, a slider). Their value goes to the
 * page whole, as a select's does (change.ts), never through single-writer input's proxy.
 */
const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "date",
  "datetime-local",
  "file",
  "hidden",
  "image",
  "month",
  "number",
  "radio",
  "range",
  "reset",
  "submit",
  "time",
  "week",
]);

/**
 * Files carried by a paste. Office apps add a picture rendition of copied text or cells; such a
 * paste has HTML without any <img>, and that picture must not become an attachment.
 */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (data === null) return [];
  const html = data.getData("text/html") ?? "";
  if (html.trim() !== "" && !/<img[\s>]/i.test(html)) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return fromItems.length > 0 ? fromItems : Array.from(data.files ?? []);
}
