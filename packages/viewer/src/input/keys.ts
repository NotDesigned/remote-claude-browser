/**
 * Keyboard capture and forwarding.
 *
 * keydown/keyup -> `key` msgs with CDP mods encoding (protocol Mod). Native text controls keep
 * editing and caret defaults; browser/page shortcuts that escape the field are contained.
 * Editing hosts and password fields edit natively, and change capture (change.ts) sends what
 * they hold as `value`, as it does for a value field's paste or IME commit. `text` is only the
 * fallback for a paste with files that an editing host refused, and for a paste outside any field.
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

/** The outermost editing host around `target`, or null outside one. */
export function editingHostOf(target: EventTarget | null): HTMLElement | null {
  if (!isElement(target) || !isContenteditableEchoField(target)) return null;
  let host = target;
  while (host.parentElement !== null && isContenteditableEchoField(host.parentElement))
    host = host.parentElement;
  return host;
}

/** An editing host's text as sent: an editor holding only blank lines holds nothing. */
export function sendableText(host: HTMLElement): string {
  const text = editableText(host);
  return text.trim() ? text : "";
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

/** Keys that only move the caret or the selection. */
export const CARET_KEYS: ReadonlySet<string> = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/**
 * A keydown single-writer and hybrid input leave to the text it makes: one an IME or a soft
 * keyboard sends while it composes or stands in for its text (229, Process), a dead key, or one the
 * browser cannot name. Key capture here (onKey) has its own, different test.
 */
export function isImePlaceholderKey(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode" | "key">,
): boolean {
  return (
    event.isComposing ||
    event.keyCode === 229 ||
    event.key === "Process" ||
    event.key === "Dead" ||
    event.key === "Unidentified"
  );
}
const FUNCTION_KEY = /^F(?:[1-9]|1\d|2[0-4])$/;

/** True only when a key default could leave the mirrored field or invoke viewer-browser UI. */
export function shouldPreventEchoFieldDefault(
  event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey">,
): boolean {
  if (event.key === "Escape" || FUNCTION_KEY.test(event.key)) return true;
  if (NATIVE_EDITING_KEYS.has(event.key)) return false;
  if (event.key === "Enter") {
    // LOAD-BEARING: Enter's keydown default is left alone. What keeps an input's implicit form
    // submission from happening here is default-actions.ts, which contains submission in the
    // capture phase.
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
  /**
   * The IME composition a trusted compositionstart opened in an editing host, with the preedit
   * its last trusted compositionupdate showed. Change capture sends the host's text once it ends.
   */
  let composition: { target: HTMLElement; preedit: string | null } | null = null;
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
    const host = editingHostOf(event.target);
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
      (composition !== null && composition.target === host)
    ) {
      if (kind === "down") {
        composingKeyUps.add(keyId);
        placeholderDown = { composed: event.isComposing || composition !== null };
      }
      // IME placeholders do not type remotely. Do not let an earlier raw key suppress the
      // eventual native commit when a browser omits compositionstart/compositionend.
      if (isElement(event.target)) {
        forwardedClock.forget(nearestNodeId(event.target, options.getNodeId));
      }
      return;
    }
    if (isLocalShortcut(event)) return;
    // An editing host and a password field edit natively: change capture sends what they hold.
    if (
      (host !== null || (isElement(event.target) && isPasswordField(event.target))) &&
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
    }
    if (event.key === "Enter") enterDown = kind === "down";
    // The paste event carries this device's clipboard. Never send an OS paste shortcut to the
    // remote page, which would paste the remote browser's clipboard.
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
    // Shift+Enter in an editing host is a native line break (onKey left it alone).
    if (editingHostOf(event.target) !== null && event.inputType === "insertLineBreak") return;
    if (
      !event.isTrusted ||
      event.isComposing ||
      (composition !== null && composition.target === editingHostOf(event.target)) ||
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
      const host = editingHostOf(event.target);
      if (text === "" || host !== null) {
        // A native paste would put the image into the local mirror only. Insert the text part as
        // plain text instead, which change capture forwards.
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
    // A native paste into an editing host reaches the page through change capture.
    if (editingHostOf(event.target) !== null) return;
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
    const target = editingHostOf(event.target);
    if (target === null) return;
    composition = { target, preedit: null };
    forwardedClock.forget(nearestNodeId(target, options.getNodeId));
  };
  const onCompositionUpdate = (event: CompositionEvent) => {
    if (!event.isTrusted || owned(event)) return;
    const target = editingHostOf(event.target);
    if (composition === null || composition.target !== target) return;
    composition.preedit = event.data;
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    if (owned(event)) return;
    if (placeholderDown !== null) placeholderDown.composed = true;
    const target = editingHostOf(event.target);
    if (target === null) return;
    if (!event.isTrusted) {
      // Chromium can expose an untrusted compositionend after trusted native IME input. Only the
      // exact preedit a trusted compositionupdate showed in this host may stand for its commit.
      if (composition === null || composition.target !== target) return;
      if (event.data !== "" && event.data !== composition.preedit) return;
    }
    if (event.data === "") {
      // A cancelled composition commits nothing.
      if (composition?.target === target) composition = null;
      return;
    }
    // Change capture sends the host's text on a trusted end but ignores an untrusted one.
    if (!event.isTrusted) options.flushComposing?.(target, true);
    composition = null;
  };
  const onInput = (event: Event) => {
    const input = event as InputEvent;
    if (!input.isTrusted || owned(event)) return;
    if (editingHostOf(input.target) !== null && !input.isComposing) composition = null;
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
  } else {
    const host = editingHostOf(element);
    if (host === null) return null;
    field = host;
    raw = editableText(host);
  }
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
