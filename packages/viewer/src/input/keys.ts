/**
 * Keyboard capture and forwarding outside text fields, whose keys, text, IME and paste are hybrid
 * input's alone (hybrid-input.ts).
 *
 * keydown/keyup -> `key` msgs with CDP mods encoding (protocol Mod). A control the browser edits
 * itself (a number, a date) keeps its editing and caret defaults, and change capture (change.ts)
 * sends what no key made; browser/page shortcuts are contained. `text` is a paste outside any field.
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
  /** Files pasted (screenshots, copied images): they reach the remote page as attachments. */
  onPasteFiles?(files: File[]): void;
  onEditableFocus?(focus: EditableFocus | null): void;
  onKeyDown?(event: KeyboardEvent, focus: EditableFocus | null): void;
  /**
   * A key pressed outside any mirror field, before it is forwarded raw. True when focus was moved
   * to where the remote page types (see focus-follow.ts), so the key lands there instead.
   */
  routeTyping?(event: KeyboardEvent): boolean;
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

/** The text field at `target`: a text input, a textarea or an editing host, which can be edited. */
export function hybridFieldElement(target: EventTarget | null): HTMLElement | null {
  const host = editingHostOf(target);
  if (host !== null) return host;
  return isElement(target) && isTextEditable(target) ? target : null;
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
 * A keydown hybrid input leaves to the text it makes: one an IME or a soft keyboard sends while it
 * composes or stands in for its text (229, Process), a dead key, or one the browser cannot name. Key
 * capture here (onKey) has its own, different test.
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
  const composingKeyUps = new Set<string>();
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
  const onKey = (event: KeyboardEvent, kind: "down" | "up") => {
    if (!event.isTrusted || hybridFieldElement(event.target) !== null) return;
    const keyId = event.code || event.key;
    if (kind === "up" && composingKeyUps.delete(keyId)) return;
    // Before the IME placeholder bail-out: a Process key here means an IME is starting with no
    // field to compose in. Moving focus now lets the composition, or the letter, land in one.
    if (kind === "down" && !event.isComposing && options.routeTyping?.(event) === true) {
      composingKeyUps.add(keyId);
      return;
    }
    if (
      event.isComposing ||
      event.key === "Process" ||
      event.keyCode === 229 ||
      event.which === 229
    ) {
      if (kind === "down") composingKeyUps.add(keyId);
      // IME placeholders do not type remotely. Do not let an earlier raw key suppress the
      // eventual native commit when a browser omits compositionstart/compositionend.
      if (isElement(event.target)) {
        forwardedClock.forget(nearestNodeId(event.target, options.getNodeId));
      }
      return;
    }
    if (isLocalShortcut(event)) return;
    if (kind === "down") composingKeyUps.delete(keyId);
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
    if (
      !event.isTrusted ||
      event.isComposing ||
      (event.inputType !== "insertLineBreak" && event.inputType !== "insertParagraph") ||
      hybridFieldElement(event.target) !== null ||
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
    if (!event.isTrusted || hybridFieldElement(event.target) !== null) return;
    const files = options.onPasteFiles === undefined ? [] : pastedFiles(event.clipboardData);
    if (files.length > 0) {
      options.onPasteFiles?.(files);
      if ((event.clipboardData?.getData("text/plain") ?? "") === "") {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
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
    event.preventDefault();
  };
  options.doc.addEventListener("focusin", onFocusIn, true);
  options.doc.addEventListener("focusout", onFocusOut, true);
  options.doc.addEventListener("keydown", onKeyDown, true);
  options.doc.addEventListener("keyup", onKeyUp, true);
  options.doc.addEventListener("beforeinput", onBeforeInput, true);
  options.doc.addEventListener("paste", onPaste, true);
  notifyFocus();
  return () => {
    options.doc.removeEventListener("focusin", onFocusIn, true);
    options.doc.removeEventListener("focusout", onFocusOut, true);
    options.doc.removeEventListener("keydown", onKeyDown, true);
    options.doc.removeEventListener("keyup", onKeyUp, true);
    options.doc.removeEventListener("beforeinput", onBeforeInput, true);
    options.doc.removeEventListener("paste", onPaste, true);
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
 * Inputs the browser edits with its own box, picker or spinner. Their value goes to the page whole
 * (change.ts): a number or a date has no selection a script can read, so an edit of one cannot be
 * told as keys.
 */
const VALUE_INPUT_TYPES = [
  "checkbox",
  "color",
  "date",
  "datetime-local",
  "month",
  "number",
  "radio",
  "range",
  "time",
  "week",
];
const NON_TEXT_INPUT_TYPES = new Set([
  ...VALUE_INPUT_TYPES,
  "button",
  "file",
  "hidden",
  "image",
  "reset",
  "submit",
]);

/** A control whose value goes to the page whole: a select, or an input of VALUE_INPUT_TYPES. */
export function isValueControl(element: Element): element is HTMLInputElement | HTMLSelectElement {
  if (hybridFieldElement(element) !== null) return false;
  const tag = element.tagName.toLowerCase();
  if (tag === "select") return true;
  return (
    tag === "input" && VALUE_INPUT_TYPES.includes((element as HTMLInputElement).type.toLowerCase())
  );
}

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
