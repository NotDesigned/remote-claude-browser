/**
 * Keeps the viewer's keyboard focus on the field the remote page is typing into.
 *
 * Page mode forwards a key pressed outside any mirror field as a raw key, which the remote browser
 * delivers to whatever it has focused. The two sides drift whenever the remote page moves focus by
 * itself (autofocus, focus returning to a composer after sending), and then the local IME never
 * engages: with nothing editable focused here, pinyin keys go out as Latin letters.
 *
 * The agent reports the remote focus (REMOTE_FOCUS_EVENT). On a desktop, while the mirror has
 * focus and the person is not busy with something local, the matching mirror field is focused;
 * when the mirror has no such node (a field it does not show), a hidden textarea takes the keys
 * and the IME, and sends committed text. Touch devices are only followed when a key arrives:
 * focusing a field there would pop up the soft keyboard unasked.
 *
 * Either way, someone typing whose field the page took away (a chat composer mounted anew after
 * sending) is followed to the field the page focuses instead, at once: their keyboard was open
 * already, and what they type next must not go nowhere. When the page put a field just like it in
 * its place in the same change, focus goes there before anything else can happen: a phone's soft
 * keyboard, which closes once nothing is focused, stays open, and no key lands on the page body
 * while the remote focus report is on its way.
 */
import { editHash, editableText, type EditState, type RemoteFocus } from "@mirror/protocol";
import { caretToEnd } from "./caret-tail";
import { deepActiveElement, editingHostOf, isTextEditable } from "./keys";
import { pressSends } from "./page-controls";
import { isElement } from "./pointer";

export interface HiddenKeyboard {
  focus(point?: { clientX: number; clientY: number }): void;
  hasFocus(): boolean;
  blur(): void;
  /** Types this as one would there. */
  type(text: string): void;
  composing?(): boolean;
}

export interface FocusFollowOptions {
  rootDoc: Document;
  getNode(id: number): Node | null;
  /** Whether the person sees the field; not every one behind the page's picture. */
  sees?(field: Element): boolean;
  /** A picture lies over the page: its hidden field takes the keys of any that is not seen, on a phone too. */
  pictured?(): boolean;
  /** Created on first use, in the document around the replay. */
  hiddenKeyboard(): HiddenKeyboard | null;
  /** Desktop only: focus follows the remote page by itself. */
  followsByItself: boolean;
  /** Puts focus back into the mirror once the remote page has no field focused. */
  focusMirror(): void;
  /**
   * The page's `field` holds `text` already (typed after sending, maybe nothing): hybrid input
   * (hybrid-input.ts) takes it as the page's text; inserted here, it would be taken for the person's
   * edit and sent to the page a second time.
   */
  carry(field: Element, text: string): void;
  /**
   * `field` takes the place of `gone`, which still waited for the page's text (hybrid-input.ts):
   * true when hybrid input carried over what the page's field holds.
   */
  handOver(gone: Element, field: Element): boolean;
  /** The page has not acknowledged the person's last press: a report may be from before it. */
  pressOutstanding(): boolean;
  /** Nor something else that was done since. */
  outstanding(): boolean;
  now?(): number;
}

/** Typing this recently, in a field the page then removed, is typing that goes on. */
export const STRANDED_TYPING_MS = 5_000;

export interface FocusFollower {
  remoteFocus(focus: RemoteFocus): void;
  /**
   * Other fields are seen than before: the one that the page has focused may be among them. Typing goes
   * on there, once it shows all that the hidden one was given, at the end of it.
   */
  look(): void;
  /**
   * An acknowledgement settled, with what it says of the page's focused field (`undefined`: not
   * known). A report that came before the page acknowledged a press is followed only now, if the
   * page's focus is still there: the person may have pressed another field since it was made.
   */
  settled(edit: EditState | null | undefined): void;
  /** Install the local-activity watchers in one replay document; returns their cleanup. */
  watch(doc: Document): () => void;
  /**
   * For a key pressed outside any mirror field: when the remote page has a field focused, move
   * focus there (or to the hidden textarea) so that this key and the IME land in it. True when
   * the key must not also go out as a raw key.
   */
  routeTyping(event: KeyboardEvent): boolean;
  current(): RemoteFocus | null;
}

/** Desktop: a fine pointer and no touch-first browser. Mirrors the phone checks in app.tsx. */
export function followsFocusByItself(view: Window | null): boolean {
  if (view === null) return false;
  if (/\bMobi|Android|iPhone|iPad/.test(view.navigator?.userAgent ?? "")) return false;
  try {
    if (view.matchMedia?.("(pointer: coarse)").matches) return false;
  } catch {
    // An old browser without media queries is a desktop one.
  }
  return true;
}

/** A key that an input method has taken: what it types comes later. */
const isImeKey = (event: KeyboardEvent) => event.key === "Process" || event.keyCode === 229;
/** A printable key a field would insert, or the IME's placeholder; never a shortcut. */
export function typesText(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isImeKey(event)) return true;
  return [...event.key].length === 1;
}

export function createFocusFollower(options: FocusFollowOptions): FocusFollower {
  let remote: RemoteFocus | null = null;
  /** `remote` came while a press was not acknowledged, and is not followed yet. */
  let early = false;
  /** What the page's field held as it took the last input; undefined when this replay is behind that. */
  let told: EditState | null | undefined = null;
  let composing = false;
  let pointerHeld = false;
  let typedAt = Number.NEGATIVE_INFINITY;
  const now = options.now ?? Date.now;
  const docs = new Set<Document>();

  const mirrorField = (focus: RemoteFocus): Element | null => {
    if (focus.id < 0) return null;
    const node = options.getNode(focus.id);
    if (!isElement(node) || !node.isConnected || !isTextEditable(node)) return null;
    // One that has the focus here keeps it: come in place of another, it is seen only in a moment.
    const hasFocus = node === deepActiveElement(options.rootDoc);
    const isKnown = hasFocus || takesPlace(node) || options.sees?.(node) !== false;
    return isKnown ? node : null;
  };
  const hiddenHasFocus = () => options.hiddenKeyboard()?.hasFocus() === true;
  /** Someone selecting text here to copy it would lose the selection to a focus change. */
  const selectingLocally = () => {
    for (const doc of docs) {
      const selection = doc.getSelection?.();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) continue;
      const anchor = selection.anchorNode;
      const owner = anchor?.nodeType === 1 ? (anchor as Element) : anchor?.parentElement;
      if (!owner || !isTextEditable(owner.closest?.("input,textarea,[contenteditable]") ?? null))
        return true;
    }
    return false;
  };
  const busy = () =>
    composing ||
    options.hiddenKeyboard()?.composing?.() === true ||
    pointerHeld ||
    selectingLocally();
  /** The picture's hidden field has it instead, and so keeps a phone's keyboard open. */
  let isHeld = false;
  /** Typing a moment ago, and no field here has focus any more: the page took it away. */
  const stranded = () => {
    if (now() - typedAt > STRANDED_TYPING_MS || pointerHeld) return false;
    if (hiddenHasFocus()) return isHeld;
    const active = deepActiveElement(options.rootDoc);
    return active === null || !isTextEditable(active);
  };

  /** The editor that sent last, by Enter or a press, and those that were there then. */
  let lastSent: { from: Element; beside: WeakSet<Element> } | null = null;
  const sends = (from: Element, doc: Document) => {
    lastSent = { from, beside: new WeakSet(doc.querySelectorAll?.("[contenteditable]") ?? []) };
  };
  /** An editor that has come since `gone` sent. */
  const isSince = (gone: Element, field: Element) =>
    lastSent?.from === gone &&
    (field as HTMLElement).isContentEditable &&
    !lastSent.beside.has(field);
  /**
   * The one field in `doc` that stands where `gone` stood: same kind, id and labels. A composer says
   * something else to who begins and to who replies: what comes for a message that was sent is known by its
   * name alone. An editor that was there before is another, as a box to comment in beside one to reply in.
   */
  const replacementOf = (gone: Element, doc: Document): HTMLElement | null => {
    const same = (field: Element, ...names: string[]) =>
      names.every((name) => field.getAttribute(name) === gone.getAttribute(name));
    const isNamed = ["id", "data-testid"].some((name) => gone.getAttribute(name) !== null);
    let found: HTMLElement | null = null;
    for (const field of doc.querySelectorAll?.("input, textarea, [contenteditable]") ?? []) {
      if (field === gone || !field.isConnected || !isTextEditable(field)) continue;
      // The editing host, not an element inside it.
      if ((field.parentElement as HTMLElement | null)?.isContentEditable === true) continue;
      if (
        field.tagName !== gone.tagName ||
        (field as HTMLInputElement).type !== (gone as HTMLInputElement).type ||
        !same(field, "id") ||
        (!same(field, "role", "aria-label", "placeholder", "data-placeholder") &&
          !(isNamed && same(field, "data-testid") && isSince(gone, field)))
      )
        continue;
      if (found !== null) return null;
      found = field as HTMLElement;
    }
    return found;
  };
  /** Each field's text when Enter was last pressed in it: what a page that sends on Enter sent. */
  const textAtEnter = new WeakMap<Element, string>();
  const textOf = (field: Element) =>
    (field as HTMLElement).isContentEditable
      ? editableText(field)
      : ((field as HTMLInputElement).value ?? "");
  /** The field (an editing host itself) last typed in: once the page removes it, see carryInto. */
  let typedIn: Element | null = null;
  /** Whether the page has put a field where the one was that was typed in a moment ago. */
  const takesPlace = (field: Element): boolean =>
    typedIn !== null &&
    // It may go a moment after the page's focus.
    (!typedIn.isConnected || isSince(typedIn, field)) &&
    now() - typedAt <= STRANDED_TYPING_MS &&
    replacementOf(typedIn, field.ownerDocument) === field;
  /**
   * Keys typed after sending, before the page's new field reached this replay, went into the old
   * one, and the gateway typed them into the page's new field. They go on in `field` too, or its
   * next edit would send its text without them and take them off the page again.
   */
  const carryInto = (field: Element, gone: Element) => {
    typedIn = null;
    // The replay was further behind: `gone` showed a field the page had removed already.
    if (options.handOver(gone, field) || gone.isConnected) return;
    const sent = textAtEnter.get(gone);
    if (sent === undefined) return;
    const typedSince = textOf(gone);
    if (!typedSince.startsWith(sent)) return;
    // Without the line break that a text area makes of Enter by itself.
    options.carry(field, typedSince.slice(sent.length).replace(/^\n/, ""));
  };
  /** The focused field was just removed while someone typed in it: take the one put in its place. */
  const replaceRemoved = (gone: Element, doc: Document) => {
    if (gone.isConnected || now() - typedAt > STRANDED_TYPING_MS || pointerHeld) return;
    if (hiddenHasFocus()) return;
    const active = deepActiveElement(options.rootDoc);
    if (active !== null && isTextEditable(active)) return;
    const field = replacementOf(gone, doc);
    // Its replacement may come in a later change: focus follows the page there (moveTo).
    if (field === null) {
      isHeld = options.pictured?.() === true;
      if (isHeld) options.hiddenKeyboard()?.focus();
      return;
    }
    field.focus({ preventScroll: true });
    if (field.isContentEditable) caretToEnd(field);
    carryInto(field, gone);
  };

  /**
   * The field here lacks some of what the hidden one was given, or its caret is not at the end of it. A word
   * that is composed there still ends as the focus goes: its letters would stand in the page as they are.
   */
  const isBehind = (focus: RemoteFocus): boolean => {
    const field = hiddenHasFocus() ? mirrorField(focus) : null;
    if (field === null) return false;
    if (options.hiddenKeyboard()?.composing?.() === true) return true;
    if (options.outstanding() || told === undefined) return true;
    if (told?.node !== focus.id) return false;
    const text = textOf(field);
    // In which of the lines at its end that are empty the page's caret is, as in or under a code block, it
    // does not say.
    return told.hash !== editHash(text) || told.sel[1] < told.len || text.endsWith("\n");
  };

  const moveTo = (focus: RemoteFocus): boolean => {
    const field = mirrorField(focus);
    if (field !== null) {
      isHeld = false;
      const isFromHidden = hiddenHasFocus();
      if (deepActiveElement(options.rootDoc) !== field) {
        (field as HTMLElement).focus({ preventScroll: true });
        // An editing host takes focus with its caret at the start; typing continues at the end.
        if ((field as HTMLElement).isContentEditable) caretToEnd(field as HTMLElement);
      }
      // Focus follows the page into the field it put in place of the one being typed in.
      if (takesPlace(field)) carryInto(field, typedIn!);
      // What was typed into the hidden one was typed in this.
      if (isFromHidden) [typedIn, typedAt] = [editingHostOf(field) ?? field, now()];
      return true;
    }
    const hidden = options.hiddenKeyboard();
    if (hidden === null) return false;
    if (!hidden.hasFocus()) hidden.focus();
    return true;
  };

  const follower: FocusFollower = {
    current: () => remote,
    look() {
      if (remote !== null && !early && hiddenHasFocus()) follower.remoteFocus(remote);
    },
    settled(edit) {
      told = edit;
      if (remote === null || options.pressOutstanding()) return;
      if (!early) return follower.look();
      early = false;
      // Elsewhere by now: the page reports that too. (Below 0: in a frame the page cannot name.)
      if (edit === null || (edit !== undefined && edit.node >= 0 && edit.node !== remote.id))
        return;
      follower.remoteFocus(remote);
    },
    remoteFocus(focus) {
      remote = focus;
      early = false;
      const ours = options.rootDoc.hasFocus() || hiddenHasFocus();
      if (!focus.editable) {
        // Letters typed into the hidden textarea now would become text the page has nowhere to
        // put, and its single-key shortcuts would stop working.
        if (hiddenHasFocus()) {
          options.hiddenKeyboard()?.blur();
          options.focusMirror();
        }
        return;
      }
      if (stranded()) {
        // Only to a field the mirror shows: a phone must not get a hidden one instead, but the picture's.
        const isShown = mirrorField(focus) !== null;
        if (isShown ? !isBehind(focus) : options.followsByItself || options.pictured?.())
          moveTo(focus);
        return;
      }
      early = options.pressOutstanding();
      if (early) return;
      if (!options.followsByItself || !ours || busy() || isBehind(focus)) return;
      moveTo(focus);
    },
    routeTyping(event) {
      if (remote === null || !remote.editable || !typesText(event) || composing) return false;
      if (isElement(event.target) && isTextEditable(event.target)) return false;
      if (!moveTo(remote)) return false;
      // Chromium types nothing for a key in which the focus goes to another document.
      if (hiddenHasFocus() && !isImeKey(event)) {
        event.preventDefault();
        options.hiddenKeyboard()?.type(event.key);
      }
      return true;
    },
    watch(doc) {
      docs.add(doc);
      const start = () => (composing = true);
      const end = () => (composing = false);
      // A press elsewhere is where the person went: no longer typing.
      const down = ({ target }: Event) => {
        pointerHeld = true;
        // One types on in an editor after sending (hybrid-input.ts).
        const isEditor = typedIn !== null && (typedIn as HTMLElement).isContentEditable;
        if (isEditor && isElement(target) && pressSends(target)) sends(typedIn!, doc);
        else typedAt = Number.NEGATIVE_INFINITY;
      };
      // One types on after sending, also in the hidden field, where what sends is pressed here: on the page
      // itself, or through the picture where its field grows.
      const press = (event: MouseEvent) => {
        const { target } = event;
        if (isElement(target) && pressSends(target) && hiddenHasFocus()) event.preventDefault();
      };
      const up = () => (pointerHeld = false);
      // A release outside this document never reaches it; a move without a button tells.
      const move = (event: PointerEvent) => {
        if (event.buttons === 0) pointerHeld = false;
      };
      const typed = (event: Event) => {
        const target = event.target;
        if (!isElement(target) || !isTextEditable(target)) return;
        typedAt = now();
        const host = editingHostOf(target) ?? target;
        typedIn = host;
        const key = event as KeyboardEvent;
        if (key.type !== "keydown" || key.key !== "Enter" || key.shiftKey || key.isComposing)
          return;
        textAtEnter.set(host, textOf(host));
        sends(host, doc);
      };
      // A removed field blurs while the replay applies the page's change; what the change adds
      // in its place is there once that change is applied, which is before the next task.
      const lost = (event: FocusEvent) => {
        const target = event.target;
        if (!isElement(target) || !isTextEditable(target) || event.relatedTarget !== null) return;
        queueMicrotask(() => replaceRemoved(target, doc));
      };
      doc.addEventListener("compositionstart", start, true);
      doc.addEventListener("compositionend", end, true);
      doc.addEventListener("pointerdown", down, true);
      doc.addEventListener("mousedown", press, true);
      doc.addEventListener("pointerup", up, true);
      doc.addEventListener("pointercancel", up, true);
      doc.addEventListener("pointermove", move, true);
      doc.addEventListener("keydown", typed, true);
      doc.addEventListener("beforeinput", typed, true);
      doc.addEventListener("focusout", lost, true);
      return () => {
        docs.delete(doc);
        doc.removeEventListener("compositionstart", start, true);
        doc.removeEventListener("compositionend", end, true);
        doc.removeEventListener("pointerdown", down, true);
        doc.removeEventListener("mousedown", press, true);
        doc.removeEventListener("pointerup", up, true);
        doc.removeEventListener("pointercancel", up, true);
        doc.removeEventListener("pointermove", move, true);
        doc.removeEventListener("keydown", typed, true);
        doc.removeEventListener("beforeinput", typed, true);
        doc.removeEventListener("focusout", lost, true);
      };
    },
  };
  return follower;
}
