/**
 * Hybrid input: the person edits the replay's own text field natively, as on the legacy path, so
 * the device's caret, selection handles, long-press menus, copy and paste, autocorrect, dictation
 * and IME work as in any field; what reaches the page is single-writer input's: trusted keys and
 * Input.insertText, each with an input sequence number, never a whole-field `value` and never
 * execCommand in the page.
 *
 * Delivery. Each committed edit (an `input` outside a composition, a composition's end, a paste,
 * a cut, a drop, an autocorrect's replacement, a deletion of any extent) is the difference between
 * the field before it (taken at `beforeinput` or `compositionstart`) and after it. The page's caret
 * is first moved to where the edit began, then hybrid-plan.ts tells the edit as keys. The model is
 * what the page's field holds and where its selection is, as far as this viewer has sent: a moved
 * selection (a tap, a drag, arrows, a long press, Select All) is sent as arrow presses from the
 * model's selection, Shift held to select, or from an end of the field after Select All when the
 * page's caret is not known (a press that reached the page, a key the page handled). Selection
 * moves are sent shortly after they settle while the person is at the field, and always before the
 * next edit, Enter or a forwarded key. Enter, Tab, Escape and shortcuts that are not native edits
 * go to the page as keys, after every edit before them.
 *
 * Convergence. While the page has not acknowledged everything sent, its changes to the field are
 * held back: a text input's or textarea's replay value is taken over only here (pageValue), an
 * editing host's mutations by the echo filter (pipeline/echo.ts) in ack mode. Once every input is
 * acknowledged and the person is not mid-edit, the page's field is the truth: what it changed by
 * itself (cleared after sending, an input rule, autocomplete) is shown, the caret mapped through
 * the change, and the model becomes the page's text.
 *
 * Enter. The page's change wins, but what the person typed after Enter stays: it went to the page
 * as input after Enter. When the page took the sent text away and holds only part of what was typed
 * after it (it cleared after some of it had landed), that text is typed into the cleared field
 * again, and nothing else: the sent text is never typed again.
 */
import {
  editableOffset,
  editablePoint,
  editableText,
  normalizeEditableText,
  editHash,
  Mod,
  type RemoteFocus,
  type TabId,
  type InputUp,
} from "@mirror/protocol";
import { eventMods, keyEventMessage, keyMessage, sendKeyPress } from "./encode";
import {
  CARET_KEYS,
  collectSubtreeNodeIds,
  editExpect,
  editingHostOf,
  isImePlaceholderKey,
  isContenteditableEchoField,
  isTextEditable,
  pastedFiles,
  type EditableFocus,
} from "./keys";
import { isPasswordField } from "./password";
import { isElement } from "./pointer";
import type { SettledAck } from "./input-seq";
import { commonEnds } from "./proxy-plan";
import {
  holds,
  mapSel,
  planHybridEdit,
  restoreOps,
  walkOps,
  type FieldState,
  type HybridOp,
  type LastKey,
  type Sel,
} from "./hybrid-plan";

/** A selection move is sent once it has been still this long. */
export const SELECTION_SETTLE_MS = 120;
/** How long after the person's last press or key in the field a selection move is theirs. */
export const ENGAGED_MS = 3_000;
/** After an ack the gateway could not fence, the page's value waits this long before it shows. */
export const DISPATCH_WAIT_MS = 500;
/** The page keeps the text Enter sent this long after it: it did not send it. */
export const RELEASE_MS = 5_000;
/** A page change of the editing host while the person is not editing it: its copy this soon after. */
export const MUTATION_CHECK_MS = 300;
/** While text may have been sent, the page's copy of the editor is checked this often. */
export const POLL_MS = 1_000;
/** Shift+Enter's line break comes this soon after its key. */
const SHIFT_ENTER_MS = 1_000;

/** A field as hybrid input reads and writes it. */
export interface HybridField {
  readonly element: HTMLElement;
  readonly kind: "value" | "editable";
  /** A single-line input: Shift+Enter breaks no line there. */
  readonly singleLine: boolean;
  read(): FieldState;
  text(): string;
  /** Shows `text` (only the part that differs is written) with the selection `sel`. */
  write(text: string, sel: Sel): void;
}

export interface HybridLab {
  edits: number;
  ops: number;
  presses: number;
  inserts: number;
  walks: number;
  walkPresses: number;
  enters: number;
  forwarded: number;
  pageApplied: number;
  restores: number;
  adopted: number;
  undelivered: number;
  /** Keys sent to a page menu instead of moving the caret here. */
  menuKeys: number;
  /** What each page change did (inputlab: lengths and decisions, never the text). */
  changes: string[];
}

export function createHybridLab(): HybridLab {
  return {
    edits: 0,
    ops: 0,
    presses: 0,
    inserts: 0,
    walks: 0,
    walkPresses: 0,
    enters: 0,
    forwarded: 0,
    pageApplied: 0,
    restores: 0,
    adopted: 0,
    undelivered: 0,
    menuKeys: 0,
    changes: [],
  };
}

export interface HybridInputOptions {
  /** Hybrid input is this tab's mode and this viewer drives. */
  active(): boolean;
  tab(): TabId | null;
  /** Sends one input message; false when it was not sent. */
  send(message: InputUp): boolean;
  lastStamped(tab: TabId): number;
  outstanding(tab: TabId): number;
  getNodeId(node: Node): number;
  /** The replay node of a recorder id. */
  nodeFor?(id: number): Node | null;
  /** The echo filter, which holds back the page's changes to an editing host while it is typed in. */
  echo?: {
    input(focus: EditableFocus): void;
    keyDown(event: KeyboardEvent, focus: EditableFocus | null): void;
  };
  /** Asks for the page's copy of the focused editing host (the mirror's editable patch). */
  reconcile?(nodeId?: number): boolean;
  onPasteFiles?(files: File[]): void;
  /** The field of a replay element (tests replace it). */
  fieldFor?(element: Element): HybridField | null;
  lab?: HybridLab;
  now?(): number;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
}

export interface HybridInput {
  /** Listens in one replay document; returns the cleanup. */
  attach(doc: Document): () => void;
  /** The target is a text field hybrid input edits: the legacy capture leaves it alone. */
  owns(target: EventTarget | null): boolean;
  /**
   * A press in the field being edited, which the page has focused already: it only moves the
   * selection, which goes to the page as arrows, so the press itself is not sent.
   */
  localPress(target: EventTarget | null): boolean;
  /** The page's focus report. */
  remoteFocus(focus: RemoteFocus | null): void;
  /**
   * The page changed nodes (recorder ids): when that is the editing host being edited and the
   * person is not editing it, its copy is asked for shortly (the change may not apply to nodes
   * this browser made).
   */
  pageMutation(ids: readonly number[]): void;
  /** A text field's value in the page's stream (rrweb Input): true when hybrid input takes it. */
  pageValue(nodeId: number, text: string): boolean;
  /** An acknowledgement of the active tab settled. */
  settled(ack: SettledAck): void;
  /** The replay applied more of the page's stream. */
  replayApplied(): void;
  /** The focused editing host was patched from the page's copy. */
  patched(): void;
  /** Nothing sent is unacknowledged and the person is not in the middle of an edit. */
  idle(): boolean;
  /** Sends what is edited and not sent yet, an open composition's text too (a press elsewhere). */
  flush(): void;
  /**
   * The text the page's field holds, as the page's: what was typed after sending (maybe nothing),
   * carried into the field the page mounted in place of the one it sent from (focus-follow.ts).
   * Never sent. An editing host waits for its replay to show it (pending), however much of it
   * shows yet, and what is typed meanwhile goes to the page only. False when this is not a field
   * hybrid input edits.
   */
  carry(target: Element, text: string): boolean;
  /**
   * The page put `target` in place of `gone` while `gone` still waited for the page's text (carry):
   * what was typed into the page's field since the last Enter is the page's text of `target` now,
   * and `target` waits in turn. False when `gone` was not waiting.
   */
  handOver(gone: Element, target: Element): boolean;
  /** The field being edited, as the page holds it as far as this viewer knows (inputlab). */
  model(): (FieldState & { selKnown: boolean; nodeId: number }) | null;
  /** The field being edited as it is here (inputlab). */
  local(): FieldState | null;
  dispose(): void;
}

interface Session {
  field: HybridField;
  model: FieldState;
  /** The page's selection is the model's. */
  selKnown: boolean;
  /** The field before the edit under way. */
  before: FieldState | null;
  composing: boolean;
  /**
   * The person edited the field since the last commit (an input event of theirs came): only then
   * does a difference from the model become an edit sent to the page. Any other difference in an
   * editing host is the page's, applied by the replay (dictation, a late clear).
   */
  dirty: boolean;
  /** An editing host holds nodes this browser made (native edits) since its last patch. */
  native: boolean;
  lastKey: { key: LastKey; event: KeyboardEvent } | null;
  /** Value fields: the page's latest value from the stream, held back while typing. */
  pageValue: string | undefined;
  /** The person's selection, last seen while the field held the model's text. */
  localSel: Sel;
  /**
   * Text the page holds is still on its way to this field's replay (carry): the person's typing
   * goes to the page without being written here, until every input is acknowledged and the
   * field shows the page's text. The replay can be further behind than one field: it may show a
   * field the page has sent from and removed since, and fill it with that message's text.
   */
  pending: boolean;
  /** Where the model's text after the last Enter in a pending field begins (handOver). */
  pendingFrom: number;
}

/**
 * Enter, or a press on a button, may have sent the field: until the page shows what it did, the
 * text it held (`sent`, the model's text then) is kept apart. What is typed after it is sent as
 * usual; an edit of the sent text itself waits (`deferred`): if the page cleared the field, it
 * edits a message that is gone and is dropped, else it is sent once the page is known to have
 * kept the text (RELEASE_MS, or the next Enter).
 */
interface EnterMark {
  session: Session;
  sent: string;
  /** Where the sent text ends in the field here; what follows was typed after Enter. */
  localEnd: number;
  /** The field here at the last edit. */
  local: string;
  deferred: boolean;
  /**
   * An editing host is emptied here at once (clearSent): the field shows only what was typed
   * after Enter (`localEnd` 0), as the page will once it has sent. Typing on in a composition
   * then never needs the page's clear written under it: the page's acknowledgement says when it
   * cleared, and only the model changes. If the page kept the text, it is shown again.
   */
  cleared: boolean;
}

/** Keys a page menu attached to the field takes while it is open. */
const MENU_KEYS = new Set(["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"]);
/** How far from the field a visible listbox or menu still belongs to it, in CSS pixels. */
const MENU_REACH_PX = 400;

/**
 * A page menu is open for the field: the field says so (aria-expanded, aria-activedescendant),
 * or a visible listbox or menu with options is shown next to it (claude.ai's slash commands and
 * mentions, a search box's suggestions).
 */
function menuOpenFor(field: HTMLElement): boolean {
  if (field.getAttribute("aria-expanded") === "true") return true;
  if ((field.getAttribute("aria-activedescendant") ?? "") !== "") return true;
  const doc = field.ownerDocument;
  if (typeof doc.querySelectorAll !== "function") return false;
  const box = field.getBoundingClientRect();
  for (const list of doc.querySelectorAll('[role="listbox"],[role="menu"]')) {
    if (field.contains(list)) continue;
    if (list.querySelector('[role="option"],[role="menuitem"]') === null) continue;
    const rect = list.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.bottom < box.top - MENU_REACH_PX || rect.top > box.bottom + MENU_REACH_PX) continue;
    return true;
  }
  return false;
}

/** Blocks an editing host holds its lines in; an emptied field keeps its first one. */
const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "PRE",
  "BLOCKQUOTE",
]);

/** What a press on may send the field being edited. */
const SEND_CONTROLS = "button,[role=button],input[type=submit],input[type=button]";
/** A control that says it sends (claude.ai: `chat-input-send`, "Send message"). */
const SEND_BUTTON =
  'button[type=submit],input[type=submit],[data-testid*="send" i],[aria-label*="send" i],[aria-label*="发送"]';
/** A control that stops a reply being written (claude.ai/code: `code-prompt-stop`, "Stop"). */
const STOP_BUTTON =
  '[data-testid*="stop" i],[aria-label="Stop" i],[aria-label*="stop generating" i],[aria-label*="stop response" i],[aria-label*="停止"]';
/** How many ancestors of the field are searched for its own send and stop controls. */
const CONTROL_REACH = 8;

const isShown = (element: Element) =>
  typeof element.getClientRects !== "function" || element.getClientRects().length > 0;

/**
 * Whether Enter in this field is known not to send: next to it the page shows a stop control and
 * no usable send control (a reply being written that a message cannot join). The field's own
 * controls are the ones in its nearest ancestor that holds any.
 */
function sendBlockedFor(field: HTMLElement): boolean {
  let box: Element | null = field.parentElement;
  for (let depth = 0; box !== null && depth < CONTROL_REACH; depth++, box = box.parentElement) {
    if (typeof box.querySelectorAll !== "function") return false;
    const stops = [...box.querySelectorAll(STOP_BUTTON)].filter(isShown);
    const sends = [...box.querySelectorAll(SEND_BUTTON)].filter(
      (button) =>
        isShown(button) &&
        !(button as HTMLButtonElement).disabled &&
        button.getAttribute("aria-disabled") !== "true",
    );
    if (stops.length === 0 && sends.length === 0) continue;
    return stops.length > 0 && sends.length === 0;
  }
  return false;
}
const NATIVE_SHORTCUTS = new Set(["a", "c", "x", "v", "z", "y"]);
const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "OS",
]);

/** `at` with its selection replaced by `text`, the caret after it. */
function replaceSelection(at: FieldState, text: string): FieldState {
  const from = Math.min(at.anchor, at.head);
  const caret = from + text.length;
  return {
    text: at.text.slice(0, from) + text + at.text.slice(Math.max(at.anchor, at.head)),
    anchor: caret,
    head: caret,
  };
}

/** The text field hybrid input edits at `target`: a text input, a textarea or an editing host. */
function hybridFieldElement(target: EventTarget | null): HTMLElement | null {
  const host = editingHostOf(target);
  if (host !== null) return host;
  if (!isElement(target)) return null;
  const tag = target.tagName.toLowerCase();
  if ((tag === "input" || tag === "textarea") && isTextEditable(target))
    return target as HTMLElement;
  return null;
}

/** An editing host's text as the page measures it, a no-break space read as a space. */
export function editableFieldText(host: Node): string {
  return editableText(host as never).replace(/\u00a0/g, " ");
}

/** The replay element's field, as hybrid input reads and writes it. */
export function domField(element: Element): HybridField | null {
  const host = hybridFieldElement(element);
  if (host === null) return null;
  if (!isContenteditableEchoField(host)) {
    const control = host as HTMLInputElement | HTMLTextAreaElement;
    const read = (): FieldState => {
      const text = control.value ?? "";
      const start = control.selectionStart ?? text.length;
      const end = control.selectionEnd ?? start;
      return control.selectionDirection === "backward"
        ? { text, anchor: end, head: start }
        : { text, anchor: start, head: end };
    };
    return {
      element: control,
      kind: "value",
      singleLine: control.tagName.toLowerCase() === "input",
      read,
      text: () => control.value ?? "",
      write(text, sel) {
        if (control.value !== text) control.value = text;
        try {
          const backward = sel.head < sel.anchor;
          control.setSelectionRange(
            Math.min(sel.anchor, sel.head),
            Math.max(sel.anchor, sel.head),
            backward ? "backward" : "forward",
          );
        } catch {
          // Some inputs have no selection.
        }
      },
    };
  }
  const doc = host.ownerDocument;
  const text = () => editableFieldText(host);
  const select = (sel: Sel) => {
    const anchor = editablePoint(host as never, sel.anchor) as {
      container: Node;
      offset: number;
    } | null;
    const head = editablePoint(host as never, sel.head) as {
      container: Node;
      offset: number;
    } | null;
    const selection = doc.getSelection();
    if (anchor === null || head === null || selection === null) return;
    try {
      selection.setBaseAndExtent(anchor.container, anchor.offset, head.container, head.offset);
    } catch {
      // A point the selection refuses: it stays where it is.
    }
  };
  return {
    element: host,
    kind: "editable",
    singleLine: false,
    read() {
      const value = text();
      const selection = doc.getSelection();
      let anchor = value.length;
      let head = value.length;
      if (selection?.anchorNode && selection.focusNode) {
        const a = editableOffset(
          host as never,
          selection.anchorNode as never,
          selection.anchorOffset,
        );
        const h = editableOffset(
          host as never,
          selection.focusNode as never,
          selection.focusOffset,
        );
        if (a >= 0 && h >= 0) {
          anchor = a;
          head = h;
        }
      }
      return { text: value, anchor, head };
    },
    text,
    write(next, sel) {
      const current = text();
      if (next === "" && current !== "") {
        // Emptied as an editor leaves an empty field: one block holding the placeholder break,
        // the caret inside it. Deleting the text alone leaves a bare block the caret falls out
        // of, and what is typed next lands beside it, outside any paragraph.
        const first = host.firstElementChild;
        const block =
          first !== null && BLOCK_TAGS.has(first.tagName) ? first : doc.createElement("p");
        for (const child of [...host.childNodes]) if (child !== block) child.remove();
        if (block.parentNode !== host) host.append(block);
        const placeholder = doc.createElement("br");
        placeholder.className = "ProseMirror-trailingBreak";
        block.replaceChildren(placeholder);
        try {
          doc.getSelection()?.setBaseAndExtent(block, 0, block, 0);
        } catch {
          // A point the selection refuses: it stays where it is.
        }
        return;
      }
      if (current !== next) {
        // Only the part that differs: the rest keeps its nodes and their replay ids.
        const { prefix, suffix } = commonEnds(current, next);
        const from = editablePoint(host as never, prefix) as {
          container: Node;
          offset: number;
        } | null;
        const to = editablePoint(host as never, current.length - suffix) as {
          container: Node;
          offset: number;
        } | null;
        if (from !== null && to !== null) {
          const range = doc.createRange();
          range.setStart(from.container, from.offset);
          range.setEnd(to.container, to.offset);
          range.deleteContents();
          const inserted = next.slice(prefix, next.length - suffix);
          if (inserted !== "") {
            // Line breaks as <br>, as a browser makes them; one that ends its block gets the
            // placeholder a browser adds (editableText does not count it), or no line shows.
            const fragment = doc.createDocumentFragment();
            inserted.split("\n").forEach((part, index) => {
              if (index > 0) fragment.append(doc.createElement("br"));
              if (part !== "") fragment.append(doc.createTextNode(part));
            });
            const last = fragment.lastChild;
            range.insertNode(fragment);
            if (inserted.endsWith("\n") && last !== null) {
              let after = last.nextSibling;
              while (after !== null && after.nodeType === 3 && after.textContent === "")
                after = after.nextSibling;
              if (after === null) {
                const placeholder = doc.createElement("br");
                placeholder.className = "ProseMirror-trailingBreak";
                (last as ChildNode).after(placeholder);
              }
            }
          }
        }
      }
      select(sel);
    },
  };
}

const sameSel = (a: Sel, b: Sel) => a.anchor === b.anchor && a.head === b.head;

export function createHybridInput(options: HybridInputOptions): HybridInput {
  const now = options.now ?? (() => performance.now());
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as number));
  const fieldFor = options.fieldFor ?? domField;
  const lab = options.lab;
  const sessions = new WeakMap<Element, Session>();
  let current: Session | null = null;
  let remoteFocusId: number | null = null;
  let mark: EnterMark | null = null;
  let releaseTimer: unknown = null;
  let mutationTimer: unknown = null;
  /** A page change of the editor came while its check was waiting: check once more after. */
  let mutationAgain = false;
  let pollTimer: unknown = null;
  /** Recorder ids seen inside the editing host being edited (its page changes name them). */
  let hostIds = new Set<number>();
  /** A patch was asked for to see whether edits of the sent text that waited can go. */
  let releaseCheck = false;
  /** When the person last pressed or typed in the field being edited. */
  let personAt = Number.NEGATIVE_INFINITY;
  let touching = false;
  /** When the page's own change to the field was last shown here. */
  let lastPageAt = Number.NEGATIVE_INFINITY;
  let shiftEnterAt = Number.NEGATIVE_INFINITY;
  let selectionTimer: unknown = null;
  let syncTimer: unknown = null;
  /** The newest final ack the page fenced, for the field's selection. */
  let lastAck: SettledAck | null = null;
  /** The last ack could not be fenced: the stream may not have the page's value yet. */
  let dispatchUntil = Number.NEGATIVE_INFINITY;
  const forwarded = new Map<string, KeyboardEvent>();
  let disposed = false;

  const active = () => !disposed && options.active();
  const nodeId = (session: Session) => options.getNodeId(session.field.element);
  /**
   * A selection move is the person's: they pressed or typed in the field lately, and the page has
   * not changed the field since (its change, applied here, moves the caret too: dictation).
   */
  const engaged = () => personAt >= lastPageAt && (touching || now() - personAt < ENGAGED_MS);

  const editableFocus = (session: Session): EditableFocus => ({
    element: session.field.element,
    nodeId: nodeId(session),
    subtreeNodeIds: collectSubtreeNodeIds(session.field.element, options.getNodeId),
  });
  /** An editing host's page changes are held back while it is typed in (echo.ts). */
  const holdEcho = (session: Session) => {
    if (session.field.kind === "editable" && nodeId(session) >= 0)
      options.echo?.input(editableFocus(session));
  };

  /**
   * The person is editing: the page's changes to the field are held back, but not for an edit of
   * text Enter may have sent, which is not sent yet (the page clearing it must show).
   */
  const holdTyping = (session: Session, inputType?: string) => {
    if (mark !== null && mark.session === session) {
      // Where the edit began: an autocorrect ends after the text it changed, a Backspace at the
      // end of the sent text deletes into it.
      const at = session.before ?? session.field.read();
      const from = Math.min(at.anchor, at.head);
      if (from < mark.localEnd) return;
      if (
        from === mark.localEnd &&
        at.anchor === at.head &&
        inputType !== undefined &&
        /^delete.*Backward$/.test(inputType)
      )
        return;
    }
    holdEcho(session);
  };

  /** Sends the ops; false when any of them was not sent. */
  const sendOps = (ops: readonly HybridOp[], keyEvent: KeyboardEvent | null, walk = false) => {
    const tab = options.tab();
    if (tab === null) return false;
    let sent = true;
    const send = (message: InputUp) => {
      if (!options.send(message)) sent = false;
    };
    for (const op of ops) {
      if (op.t === "key") {
        sendKeyPress(send, tab, op.key, op.key, op.shift === true ? Mod.Shift : 0);
        if (lab) {
          lab.presses += 1;
          if (walk) lab.walkPresses += 1;
        }
      } else if (op.t === "selectAll") {
        sendKeyPress(send, tab, "a", "KeyA", Mod.Ctrl);
      } else if (op.t === "newline") {
        sendKeyPress(send, tab, "Enter", "Enter", Mod.Shift);
      } else if (op.t === "char" && keyEvent !== null) {
        const mods = eventMods(keyEvent);
        send(keyMessage(tab, "down", keyEvent.key, keyEvent.code, mods, op.text));
        send(keyMessage(tab, "up", keyEvent.key, keyEvent.code, mods));
      } else {
        send({ t: "text", tab, insert: op.text });
        if (lab) lab.inserts += 1;
      }
    }
    if (lab) {
      lab.ops += ops.length;
      if (!sent) lab.undelivered += 1;
    }
    return sent;
  };

  const begin = (element: HTMLElement): Session | null => {
    let session = sessions.get(element);
    if (session === undefined) {
      const field = fieldFor(element);
      if (field === null) return null;
      const read = field.read();
      session = {
        field,
        model: read,
        selKnown: false,
        before: null,
        composing: false,
        dirty: false,
        native: false,
        lastKey: null,
        pageValue: undefined,
        localSel: { anchor: read.anchor, head: read.head },
        pending: false,
        pendingFrom: 0,
      };
      sessions.set(element, session);
    } else if (!session.composing && session.field.text() !== session.model.text) {
      // The page changed the field while it was not being edited here: that is its text now.
      const read = session.field.read();
      session.model = read;
      session.localSel = { anchor: read.anchor, head: read.head };
      session.selKnown = false;
      session.pageValue = undefined;
    }
    session.before = null;
    current = session;
    if (session.field.kind === "editable") rememberIds(session);
    return session;
  };

  /** The session of the field at `target`, begun if focus came without a focusin seen here. */
  const sessionAt = (target: EventTarget | null): Session | null => {
    const element = hybridFieldElement(target);
    if (element === null) return null;
    if (current?.field.element === element) return current;
    return begin(element);
  };

  const rememberIds = (session: Session) => {
    hostIds = new Set(collectSubtreeNodeIds(session.field.element, options.getNodeId));
  };

  /** The person is in the middle of an edit: their text has not all been planned. */
  const personDirty = (session: Session) =>
    session.composing ||
    session.before !== null ||
    (session.field.kind === "value" && session.field.text() !== localText(session));
  /** The field's text here as the person last left it (the model's, but for edits that wait). */
  const localText = (session: Session) =>
    mark !== null && mark.session === session ? mark.local : session.model.text;

  const idle = () => {
    const tab = options.tab();
    if (tab === null) return true;
    if (options.outstanding(tab) > 0) return false;
    return current === null || !personDirty(current);
  };

  /**
   * A pending field shows the page's text now: the person's caret goes back where it was. Only
   * once every input is acknowledged: until then the replay may show the text of a message the
   * page has sent already, in a field it has removed since.
   */
  const settlePending = (session: Session) => {
    if (!session.pending || !idle() || now() < dispatchUntil) return;
    if (session.field.text() !== session.model.text) return;
    session.pending = false;
    session.field.write(session.model.text, session.model);
    session.localSel = { anchor: session.model.anchor, head: session.model.head };
  };

  /**
   * Typing (a character, Backspace) in a pending field: sent to the page as planned from the
   * model, and not written here, where the page's text is still on its way. False for any other
   * edit, which is then made here.
   */
  const forwardPending = (session: Session, event: InputEvent): boolean => {
    if (!session.selKnown) return false;
    const { text, anchor, head } = session.model;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    let target: FieldState;
    if (event.inputType === "insertText" && event.data) {
      const at = from + event.data.length;
      target = { text: text.slice(0, from) + event.data + text.slice(to), anchor: at, head: at };
    } else if (event.inputType === "deleteContentBackward") {
      const start = from === to ? Math.max(0, from - 1) : from;
      target = { text: text.slice(0, start) + text.slice(to), anchor: start, head: start };
    } else return false;
    const lastKey = session.lastKey;
    session.lastKey = null;
    const ops = planHybridEdit(session.model, target, lastKey?.key ?? null);
    session.selKnown = sendOps(ops, lastKey?.event ?? null);
    session.model = target;
    session.localSel = { anchor: target.anchor, head: target.head };
    if (lab) lab.edits += 1;
    return true;
  };

  /** The page's field holds `text`, typed into it as the keys came: its caret is after them. */
  const pageHolds = (session: Session, text: string) => {
    const end = { anchor: text.length, head: text.length };
    session.model = { text, ...end };
    session.localSel = end;
    session.selKnown = true;
    session.dirty = false;
    session.before = null;
    session.pendingFrom = 0;
    if (session.field.kind === "value") session.field.write(text, end);
    // An editing host's replay gets them from the page, in nodes of its own, maybe in deltas
    // played already: written here as well, they would show twice and take the caret along.
    else session.pending = true;
  };

  /**
   * An editing host holds other text than the model while the person is not editing: the page's
   * change, applied by the replay. Taken as the page's before the person's next edit is planned.
   */
  const adoptDrift = (session: Session) => {
    // What a pending field shows lags the page: its text is the model's.
    if (session.field.kind !== "editable" || session.composing || session.pending) return;
    const text = session.field.text();
    if (text === localText(session)) return;
    pageChanged(session, text, idle(), true);
    if (lab) lab.adopted += 1;
  };

  const captureBefore = (session: Session) => {
    if (session.before !== null) return;
    adoptDrift(session);
    session.before = session.field.read();
  };

  /** Moves the page's selection to `to`, from the model's. */
  const walk = (session: Session, to: Sel) => {
    const ops = walkOps(session.model.text, session.selKnown ? session.model : null, to);
    session.model = { ...session.model, anchor: to.anchor, head: to.head };
    session.selKnown = true;
    if (ops.length === 0) return;
    if (lab) lab.walks += 1;
    if (!sendOps(ops, null, true)) session.selKnown = false;
  };

  /** Plans and sends the person's edit of the field since the model. */
  const commit = (session: Session, flush = false) => {
    if (session.composing && !flush) return;
    if (!session.dirty && !session.composing && session.field.kind === "editable") {
      // Nothing of the person's: what differs is the page's.
      session.before = null;
      session.lastKey = null;
      adoptDrift(session);
      return;
    }
    session.dirty = false;
    const next = session.field.read();
    const m = mark !== null && mark.session === session ? mark : null;
    const previous = m === null ? session.model.text : m.local;
    const before =
      session.before !== null && session.before.text === previous ? session.before : null;
    session.before = null;
    const lastKey = session.lastKey;
    session.lastKey = null;
    session.localSel = { anchor: next.anchor, head: next.head };
    if (next.text === previous) return;
    if (options.tab() === null) return;
    let from: Sel = before ?? session.model;
    let target: FieldState = next;
    if (m !== null) {
      // The page is told only what follows the sent text; an edit of the sent text waits.
      const toPage = (end: number) => (offset: number) =>
        offset >= end ? offset - end + m.sent.length : m.sent.length;
      if (before !== null)
        from = { anchor: toPage(m.localEnd)(before.anchor), head: toPage(m.localEnd)(before.head) };
      const { prefix, suffix } = commonEnds(m.local, next.text);
      if (prefix < m.localEnd) {
        const end = m.local.length - suffix;
        m.localEnd = end <= m.localEnd ? m.localEnd + next.text.length - m.local.length : prefix;
        m.deferred = true;
        scheduleRelease();
      }
      m.local = next.text;
      const map = toPage(m.localEnd);
      target = {
        text: m.sent + next.text.slice(m.localEnd),
        anchor: map(next.anchor),
        head: map(next.head),
      };
      // Nothing for the page: its own changes (clearing what was sent) are not held back.
      if (target.text === session.model.text) return;
    }
    if (!session.selKnown || !sameSel(from, session.model)) walk(session, from);
    const ops = planHybridEdit(
      { text: session.model.text, anchor: from.anchor, head: from.head },
      target,
      lastKey?.key ?? null,
    );
    const sent = sendOps(ops, lastKey?.event ?? null);
    session.model = target;
    session.selKnown = sent;
    session.native = true;
    if (session.field.kind === "value") session.pageValue = undefined;
    if (lab) lab.edits += 1;
    holdEcho(session);
  };

  /**
   * The page kept the text Enter sent (it did not send it): edits of it that waited go now, and
   * the field is the person's again.
   */
  const release = (session: Session | null) => {
    if (releaseTimer !== null) clearTimer(releaseTimer);
    releaseTimer = null;
    const m = mark;
    mark = null;
    if (m === null || !m.deferred || session !== m.session) return;
    session.before = null;
    session.dirty = true;
    commit(session, true);
  };
  const scheduleRelease = () => {
    if (releaseTimer !== null) clearTimer(releaseTimer);
    releaseTimer = setTimer(() => {
      releaseTimer = null;
      const session = current;
      if (mark === null || session === null || mark.session !== session) return;
      if (!idle()) {
        scheduleRelease();
        return;
      }
      if (session.field.kind === "editable") {
        if (mark.cleared) {
          // Not known to have been sent by now (no acknowledgement showed the page cleared): the
          // page's copy is asked for and decides (patched); without one, the text is shown again
          // rather than let go, so it is never taken for the person deleting it.
          if (verify(session, true)) scheduleRelease();
          else {
            restoreCleared(session);
            mark = null;
          }
          return;
        }
        if (!mark.deferred) {
          // Long enough for the page to have cleared: what follows is the field as it is, and
          // nothing is typed back into a field that may have moved on to the next message.
          mark = null;
          return;
        }
        // An editing host's replay may miss the page's change: its copy is asked for, and the
        // edits that waited go only if it still holds the sent text (patched).
        if (verify(session)) releaseCheck = true;
        else mark = null;
        return;
      }
      // Still the page's text, every input acknowledged: it kept what Enter would have sent.
      if (pageText(session) === session.model.text) release(session);
      else scheduleRelease();
    }, RELEASE_MS);
  };
  /**
   * Asks for the page's copy of the editing host being edited, if it has focus here. While Enter's
   * text is cleared here, only the release decides (`decisive`): a page that clears late still
   * holds the text at first, and its copy would put it back here.
   */
  const verify = (session: Session, decisive = false) => {
    if (!decisive && mark !== null && mark.cleared && mark.session === session) return false;
    const doc = session.field.element.ownerDocument;
    const focused = doc.activeElement;
    if (focused !== null && inField(session, focused)) return options.reconcile?.() === true;
    // Not focused here (a press on the send button took focus): that editor's copy by its id.
    const id = nodeId(session);
    if (session.field.kind !== "editable" || id < 0 || !session.field.element.isConnected)
      return false;
    return options.reconcile?.(id) === true;
  };
  /** The editing host whose convergence is watched: the one being edited, else the one sent. */
  const watched = (): Session | null =>
    current ?? (mark !== null && mark.session.field.element.isConnected ? mark.session : null);
  /**
   * While text may have been sent (a mark), the page's copy of the editor is checked every
   * POLL_MS once nothing is outstanding: its clear may not show here by itself.
   */
  const schedulePoll = () => {
    if (pollTimer !== null) return;
    pollTimer = setTimer(() => {
      pollTimer = null;
      const session = watched();
      if (mark === null || session === null || session.field.kind !== "editable") return;
      if (idle()) {
        const asked = verify(session);
        lab?.changes.push(`poll: reconcile ${asked}`);
      }
      schedulePoll();
    }, POLL_MS);
  };
  /** The page's text of the field as this replay last showed it. */
  const pageText = (session: Session) =>
    session.field.kind === "value"
      ? (session.pageValue ?? session.model.text)
      : session.field.text() === localText(session)
        ? session.model.text
        : session.field.text();

  /** Sends a moved selection: arrows from the model's to the person's. */
  const syncSelection = (session: Session) => {
    if (session.composing || (mark !== null && mark.session === session)) return;
    if (session.field.text() !== session.model.text) {
      if (session.field.kind === "value") commit(session);
      else adoptDrift(session);
    }
    const local = session.field.read();
    if (local.text !== session.model.text) return;
    session.localSel = { anchor: local.anchor, head: local.head };
    if (session.selKnown && sameSel(local, session.model)) return;
    walk(session, local);
  };

  const scheduleSelection = () => {
    if (selectionTimer !== null) clearTimer(selectionTimer);
    selectionTimer = setTimer(() => {
      selectionTimer = null;
      if (active() && current !== null && engaged()) syncSelection(current);
    }, SELECTION_SETTLE_MS);
  };

  /**
   * The page's field holds `page`, other than the model: its own change. Shown here with the
   * person's caret mapped through it; with Enter's text taken away, what was typed after Enter is
   * put back if the page lost it (`restore`: only once every input is acknowledged).
   */
  const pageChanged = (session: Session, page: string, restore: boolean, keepCaret = false) => {
    const old = session.model.text;
    const m =
      mark !== null &&
      (mark.session === session || mark.session.field.element.isConnected === false)
        ? mark
        : null;
    // The person's caret, where it is in the model's text.
    const personSel =
      m === null || m.session !== session
        ? session.localSel
        : {
            anchor: Math.max(m.sent.length, session.localSel.anchor - m.localEnd + m.sent.length),
            head: Math.max(m.sent.length, session.localSel.head - m.localEnd + m.sent.length),
          };
    // About to edit: the caret is where the person put it in what the field shows now.
    const sel = keepCaret ? session.field.read() : mapSel(old, page, personSel);
    let wanted: string | null = null;
    let caret = 0;
    let rebased: EnterMark | null = null;
    const typed = m === null || m.session !== session ? "" : m.local.slice(m.localEnd);
    if (m !== null && holds(typed, page)) {
      // The page holds nothing but (part of) what was typed after Enter: it took the sent text
      // away, and edits of it that waited go with it.
      caret = Math.max(0, Math.min(typed.length, session.localSel.head - m.localEnd));
      if (restore && typed.trim() !== "" && page !== typed) wanted = typed;
      mark = null;
      if (releaseTimer !== null) clearTimer(releaseTimer);
      releaseTimer = null;
    } else if (m !== null && m.session === session) {
      // The page changed its field otherwise (a rewrite, or text this replay showed stale): its
      // text wins, and stays apart from what follows it. Edits that waited are dropped (they
      // were planned against text the page does not hold).
      // Only what the person typed after Enter is theirs; the rest is the page's (its late
      // text included), and never typed again.
      const sent = typed !== "" && page.endsWith(typed) ? page.slice(0, -typed.length) : page;
      rebased = {
        session,
        sent,
        localEnd: sent.length,
        local: page,
        deferred: false,
        cleared: false,
      };
      mark = sent.trim() === "" ? null : rebased;
    } else if (m !== null) mark = null;
    if (lab) {
      lab.changes.push(
        `${old.length}->${page.length} mark=${m === null ? "none" : m.session === session ? "own" : "orphan"} restore=${restore} wanted=${wanted?.length ?? "-"}`,
      );
      if (lab.changes.length > 200) lab.changes.shift();
    }
    if (!keepCaret) session.field.write(page, sel);
    session.model = { text: page, anchor: sel.anchor, head: sel.head };
    session.localSel = { anchor: sel.anchor, head: sel.head };
    // Where the page's caret went with its own change is not known (an acknowledgement says).
    session.selKnown = false;
    session.pageValue = session.field.kind === "value" ? page : undefined;
    if (lab) lab.pageApplied += 1;
    lastPageAt = now();
    if (wanted === null) return;
    const ops = restoreOps(page, session.selKnown ? session.model : null, wanted, caret);
    if (ops === null) return;
    const sent = sendOps(ops, null);
    session.field.write(wanted, { anchor: caret, head: caret });
    session.model = { text: wanted, anchor: caret, head: caret };
    session.localSel = { anchor: caret, head: caret };
    session.selKnown = sent;
    if (session.field.kind === "value") session.pageValue = undefined;
    if (lab) lab.restores += 1;
    session.native = true;
    holdEcho(session);
  };

  /** With nothing outstanding, the page's field is the truth: its changes show, its caret is known. */
  const syncPage = () => {
    const session = watched();
    if (session === null || !active() || !idle()) return;
    if (now() < dispatchUntil) {
      scheduleSync(dispatchUntil - now());
      return;
    }
    if (session.pending) {
      settlePending(session);
      // Everything sent is acknowledged, so the replay shows the page: what differs is its own.
      session.pending = false;
    }
    if (session.field.element.isConnected === false) return;
    const page = pageText(session);
    if (page !== session.model.text) {
      // Typing back what the page lost goes only where the person is (the page's focus).
      pageChanged(session, page, session === current);
      if (page !== session.model.text) return;
    }
    if (mark !== null && mark.session === session) return;
    // The page's caret, from its acknowledgement, where it reports this field and this text.
    const edit = lastAck?.edit;
    const tab = options.tab();
    if (
      edit === undefined ||
      edit === null ||
      tab === null ||
      lastAck!.iseq !== options.lastStamped(tab) ||
      edit.node !== nodeId(session) ||
      edit.hash === "" ||
      edit.hash !== editHash(session.model.text) ||
      // Offsets past a trailing line break are not reported.
      normalizeEditableText(session.model.text).length !== session.model.text.length
    )
      return;
    const pageSel = { anchor: edit.sel[0], head: edit.sel[1] };
    if (session.selKnown && sameSel(pageSel, session.model)) return;
    session.model = { ...session.model, ...pageSel };
    session.selKnown = true;
    const local = session.field.read();
    if (local.text !== session.model.text || sameSel(local, pageSel)) return;
    // Acks answer this viewer's own input: where the page's caret differs from the person's, those
    // inputs put it elsewhere (a vertical move, a paste's caret), however late the answer came.
    walk(session, local);
  };

  const scheduleSync = (ms = 0) => {
    if (syncTimer !== null) return;
    syncTimer = setTimer(() => {
      syncTimer = null;
      syncPage();
    }, ms);
  };

  /**
   * Sends a key the page handles (Tab, Escape, a page menu's keys, the page's own shortcuts) after
   * every edit and selection move before it; its keyup follows when it comes. `keepsCaret`: the
   * page leaves its caret where it was. False when there is no tab to send it to.
   */
  const forwardKey = (session: Session, event: KeyboardEvent, keepsCaret: boolean): boolean => {
    commit(session, true);
    syncSelection(session);
    const tab = options.tab();
    if (tab === null) return false;
    options.send(keyEventMessage(tab, "down", event));
    forwarded.set(event.code || event.key, event);
    if (!keepsCaret) session.selKnown = false;
    return true;
  };

  /** Enter (or Ctrl/Cmd+Enter): after every edit before it, with what the field shows. */
  const sendEnter = (session: Session, mods: number, event: KeyboardEvent | null) => {
    const menu = menuOpen(session);
    // What the person sees is what Enter sends: edits that waited go first.
    if (mark !== null) {
      const m = mark;
      // Cleared here: what was typed since is committed through it, behind the earlier text, and
      // the mark this Enter makes takes over (markSent).
      if (m.cleared && m.session === session) {
        // Kept.
      } else if (
        m.session === session &&
        m.deferred &&
        idle() &&
        pageText(session) === session.model.text
      )
        release(session);
      else {
        // Not known to be the page's text still: edits of it are dropped, never sent to a field
        // that may hold something else by now. The field shows what the page was sent.
        mark = null;
        if (releaseTimer !== null) clearTimer(releaseTimer);
        releaseTimer = null;
        if (m.session === session && m.deferred) {
          const typed = m.local.slice(m.localEnd);
          const caret =
            session.model.text.length -
            typed.length +
            Math.max(0, Math.min(typed.length, session.localSel.head - m.localEnd));
          session.field.write(session.model.text, { anchor: caret, head: caret });
          session.localSel = { anchor: caret, head: caret };
        }
      }
    }
    commit(session, true);
    syncSelection(session);
    const tab = options.tab();
    if (tab === null) return;
    const expect = editExpect(session.field.element, options.getNodeId);
    const down = keyMessage(tab, "down", "Enter", "Enter", mods);
    options.send(expect === null ? down : { ...down, expect });
    if (event !== null) forwarded.set(event.code || event.key, event);
    else options.send(keyMessage(tab, "up", "Enter", "Enter", mods));
    if (lab) lab.enters += 1;
    // Enter in a page menu picks from it: nothing is sent.
    if (menu) {
      if (lab) lab.menuKeys += 1;
      session.selKnown = false;
      return;
    }
    if ((mods & Mod.Shift) === 0) markSent(session);
    // What the page's field holds after this Enter starts here (a pending field shows none of it).
    if (session.pending && (mods & Mod.Shift) === 0)
      session.pendingFrom = session.model.text.length;
    if (session.field.kind === "editable")
      options.echo?.keyDown(
        { key: "Enter", shiftKey: (mods & Mod.Shift) !== 0, isComposing: false } as KeyboardEvent,
        editableFocus(session),
      );
    // After the echo filter noted what Enter may have sent: it knows the page's clear by it.
    if ((mods & Mod.Shift) === 0) clearSent(session);
  };

  /** Shift+Enter in an editing host: sent as the key, a line break written here. */
  const lineBreak = (session: Session) => {
    commit(session, true);
    if (mark !== null && mark.session === session) {
      // As an edit after Enter: committed like one.
      const at = session.field.read();
      session.before = at;
      session.dirty = true;
      const next = replaceSelection(at, "\n");
      session.field.write(next.text, { anchor: next.anchor, head: next.head });
      session.lastKey = { key: { key: "Enter", shift: true }, event: null as never };
      commit(session);
      return;
    }
    syncSelection(session);
    const at = session.field.read();
    if (at.text !== session.model.text) return;
    const sent = sendOps([{ t: "newline" }], null);
    const next = replaceSelection(at, "\n");
    session.field.write(next.text, { anchor: next.anchor, head: next.head });
    session.model = next;
    session.localSel = { anchor: next.anchor, head: next.head };
    session.selKnown = sent;
    if (lab) lab.edits += 1;
    session.native = true;
    holdEcho(session);
  };

  /** The field may have been sent: its text is kept apart until the page shows what it did. */
  const markSent = (session: Session) => {
    const previous = mark;
    mark = null;
    if (releaseTimer !== null) clearTimer(releaseTimer);
    releaseTimer = null;
    const text = session.model.text;
    // After a cleared Enter, the field here shows only what was typed since (commit sent it
    // behind the earlier text): this Enter sends all the page holds, as far as is known.
    const shown =
      previous !== null && previous.cleared && previous.session === session ? previous.local : text;
    if (lab) lab.changes.push(`mark ${text.length} here=${session.field.text().length}`);
    if (text.trim() === "" || session.field.text() !== shown) return;
    mark = {
      session,
      sent: text,
      localEnd: shown.length,
      local: shown,
      deferred: false,
      cleared: false,
    };
    scheduleRelease();
    schedulePoll();
  };

  /**
   * Empties an editing host here as soon as Enter (or the send button) went: the person typing
   * on, often straight into a composition, does so in the field as the page will show it.
   * Waiting for the page's clear instead leaves the sent text here, the next message typed after
   * it, until the person pauses: a composition cannot be written under, and a continuous IME is
   * composing nearly all the time.
   */
  const clearSent = (session: Session) => {
    const m = mark;
    if (m === null || m.session !== session || session.field.kind !== "editable") return;
    if (m.cleared) return;
    // A reply is being written and nothing can join it: Enter sends nothing, the text stays.
    if (sendBlockedFor(session.field.element)) return;
    if (m.localEnd === 0) {
      // Already empty here (a second press after a cleared one): only the mark says so.
      m.cleared = true;
      return;
    }
    const typed = m.local.slice(m.localEnd);
    const sel = session.field.read();
    const shift = (offset: number) => Math.max(0, offset - m.localEnd);
    const caret = { anchor: shift(sel.anchor), head: shift(sel.head) };
    session.field.write(typed, caret);
    session.localSel = caret;
    m.local = typed;
    m.localEnd = 0;
    m.cleared = true;
    if (lab) lab.changes.push(`cleared ${m.sent.length} typed=${typed.length}`);
  };

  /**
   * The field here shows Enter's text again: the page kept it (did not send), or is not known to
   * have sent it. From then on it is an ordinary mark.
   */
  const restoreCleared = (session: Session) => {
    const m = mark;
    if (m === null || !m.cleared || m.session !== session) return;
    const shift = (offset: number) => offset + m.sent.length;
    const caret = { anchor: shift(session.localSel.anchor), head: shift(session.localSel.head) };
    session.field.write(m.sent + m.local, caret);
    session.localSel = caret;
    m.local = m.sent + m.local;
    m.localEnd = m.sent.length;
    m.cleared = false;
    if (lab) lab.changes.push(`restored ${m.sent.length}`);
  };

  /**
   * An acknowledgement with every input settled reports what the page's field holds. With Enter's
   * text cleared here: when the page holds just what was typed after it, it sent and cleared, and
   * the field here already shows that, so only the model follows (safe mid-composition).
   */
  const settleCleared = (edit: SettledAck["edit"]) => {
    const m = mark;
    if (m === null || !m.cleared || edit === undefined || edit === null || edit.hash === "") return;
    const session = m.session;
    if (edit.node !== nodeId(session)) return;
    const typed = m.local;
    if (normalizeEditableText(typed).length !== typed.length) return;
    if (edit.hash !== editHash(typed)) return;
    mark = null;
    if (releaseTimer !== null) clearTimer(releaseTimer);
    releaseTimer = null;
    session.model = { text: typed, anchor: edit.sel[0], head: edit.sel[1] };
    session.selKnown = true;
    if (lab) lab.changes.push(`sent and cleared ${typed.length}`);
  };

  const menuOpen = (session: Session) => menuOpenFor(session.field.element);

  const inField = (session: Session, target: EventTarget | null) =>
    isElement(target) &&
    (session.field.element === target || session.field.element.contains(target));

  const onFocusIn = (event: FocusEvent) => {
    if (!active()) return;
    const element = hybridFieldElement(event.target);
    if (element === null || current?.field.element === element) return;
    if (current !== null) end();
    begin(element);
  };
  const end = () => {
    const session = current;
    if (session === null) return;
    commit(session, true);
    session.composing = false;
    current = null;
  };
  const onFocusOut = (event: FocusEvent) => {
    const session = current;
    if (session === null || !inField(session, event.target)) return;
    const doc = session.field.element.ownerDocument;
    queueMicrotask(() => {
      if (current !== session) return;
      const focused = doc.activeElement;
      if (focused !== null && inField(session, focused)) return;
      end();
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    personAt = now();
    if (session.composing || isImePlaceholderKey(event)) {
      session.lastKey = null;
      return;
    }
    const altGraph = event.getModifierState?.("AltGraph") === true;
    const shortcut = (event.ctrlKey || event.metaKey) && !altGraph;
    if (MENU_KEYS.has(event.key) && !shortcut && !event.altKey && menuOpen(session)) {
      // A page menu attached to the field (slash commands, mentions, autocomplete) is driven
      // by these keys on the page, not by the caret here.
      event.preventDefault();
      if (event.key === "Enter") {
        sendEnter(session, eventMods(event), event);
        return;
      }
      // Tab picks an item (the page rewrites the field); Up, Down and Escape leave the caret.
      if (forwardKey(session, event, event.key !== "Tab") && lab) lab.menuKeys += 1;
      return;
    }
    if (event.key === "Enter") {
      if (event.shiftKey && !shortcut && !event.altKey && session.field.kind === "editable") {
        // An editing host's own line break is no text the page's editor would make (a browser adds a
        // placeholder break): the page makes it from Shift+Enter, and the field here shows one too.
        event.preventDefault();
        lineBreak(session);
        return;
      }
      if (event.shiftKey && !shortcut && !event.altKey && !session.field.singleLine) {
        // A line break, made here natively and sent as Shift+Enter.
        session.lastKey = { key: { key: "Enter", shift: true }, event };
        shiftEnterAt = now();
        return;
      }
      event.preventDefault();
      sendEnter(session, eventMods(event), event);
      return;
    }
    if ([...event.key].length === 1 && !shortcut) {
      session.lastKey = { key: { key: event.key, shift: event.shiftKey }, event };
      return;
    }
    session.lastKey = null;
    if (
      event.key === "Backspace" ||
      event.key === "Delete" ||
      CARET_KEYS.has(event.key) ||
      MODIFIER_KEYS.has(event.key) ||
      (shortcut && !event.altKey && NATIVE_SHORTCUTS.has(event.key.toLowerCase()))
    )
      return;
    // Tab, Escape, function keys and the page's own shortcuts: the page's to handle, after every
    // edit and selection move before them.
    event.preventDefault();
    // The page may move its caret, except for Escape.
    if (forwardKey(session, event, event.key === "Escape") && lab) lab.forwarded += 1;
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (!event.isTrusted) return;
    const down = forwarded.get(event.code || event.key);
    if (down === undefined) return;
    forwarded.delete(event.code || event.key);
    event.preventDefault();
    const tab = options.tab();
    if (tab !== null) options.send(keyMessage(tab, "up", down.key, down.code, eventMods(event)));
  };

  const onBeforeInput = (event: InputEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    personAt = now();
    const type = event.inputType;
    if (
      (type === "insertParagraph" || type === "insertLineBreak") &&
      !event.isComposing &&
      !session.composing
    ) {
      if (now() - shiftEnterAt < SHIFT_ENTER_MS && !session.field.singleLine) {
        shiftEnterAt = Number.NEGATIVE_INFINITY;
        captureBefore(session);
        holdTyping(session);
        return;
      }
      // A soft keyboard's Return without a key event: the page gets Enter.
      event.preventDefault();
      sendEnter(session, 0, null);
      return;
    }
    if (session.pending) {
      settlePending(session);
      if (session.pending && !event.isComposing && !session.composing) {
        if (forwardPending(session, event)) {
          event.preventDefault();
          return;
        }
      }
      // Any other edit is made here, on the field as it shows.
      session.pending = false;
    }
    if (!event.isComposing && !session.composing) captureBefore(session);
    session.dirty = true;
    holdTyping(session, type);
  };
  const onInput = (event: Event) => {
    const edit = event as InputEvent;
    if (!edit.isTrusted || !active()) return;
    const session = sessionAt(edit.target);
    if (session === null) return;
    // Not the person's: their edits of a pending field are sent, not made here.
    if (session.pending) return;
    session.dirty = true;
    holdTyping(session, edit.inputType);
    if (edit.isComposing) {
      session.composing = true;
      return;
    }
    // Some keyboards end a composition with input alone.
    session.composing = false;
    commit(session);
  };
  const onCompositionStart = (event: CompositionEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    personAt = now();
    session.pending = false;
    captureBefore(session);
    session.composing = true;
    session.dirty = true;
    session.lastKey = null;
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    if (!active()) return;
    const session = sessionAt(event.target);
    if (session === null || !session.composing) return;
    session.composing = false;
    commit(session);
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    personAt = now();
    const files = options.onPasteFiles === undefined ? [] : pastedFiles(event.clipboardData);
    if (files.length === 0) return;
    options.onPasteFiles?.(files);
    // The image goes to the page as an attachment; only text is pasted here.
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text === "") return;
    captureBefore(session);
    const at = session.field.read();
    const from = Math.min(at.anchor, at.head);
    const to = Math.max(at.anchor, at.head);
    const caret = from + text.length;
    session.field.write(at.text.slice(0, from) + text + at.text.slice(to), {
      anchor: caret,
      head: caret,
    });
    session.dirty = true;
    commit(session);
  };
  const onPress = (event: Event) => {
    if (!event.isTrusted || !active()) return;
    const session = current;
    if (event.type === "touchstart" || event.type === "touchend" || event.type === "touchcancel")
      touching = event.type === "touchstart";
    if (session === null) return;
    if (inField(session, event.target)) {
      personAt = now();
      // A press that reaches the page puts its caret under the pointer, not where it is here.
      if (event.type === "mousedown" && !localPressAt(event.target)) session.selKnown = false;
    }
  };
  /** A press on a button elsewhere (a send button) may send the field, as Enter does. */
  const onPressElsewhere = (event: Event) => {
    if (!event.isTrusted || !active() || current === null) return;
    if (inField(current, event.target) || !isElement(event.target)) return;
    if (event.target.closest(SEND_CONTROLS) === null) return;
    const session = current;
    // What the person typed before the press is part of what it sends.
    commit(session, true);
    if (session.composing) return;
    // Only a control that says it sends empties the field here; any other press may send it.
    const sends = event.target.closest(SEND_BUTTON) !== null;
    // After a cleared Enter, another control is not taken to send: the cleared mark stays.
    if (!sends && mark !== null && mark.cleared && mark.session === session) return;
    markSent(session);
    if (sends) clearSent(session);
  };
  const onTap = (event: TouchEvent) => {
    if (!event.isTrusted || !active() || current === null) return;
    if (inField(current, event.target) && !localPressAt(event.target)) current.selKnown = false;
  };
  const onSelectionChange = () => {
    const session = current;
    if (!active() || session === null || session.composing) return;
    if (session.field.text() !== session.model.text) return;
    const local = session.field.read();
    session.localSel = { anchor: local.anchor, head: local.head };
    if (session.selKnown && sameSel(local, session.model)) return;
    if (engaged()) scheduleSelection();
  };

  const localPressAt = (target: EventTarget | null) => {
    const session = current;
    if (!active() || session === null || !inField(session, target)) return false;
    if (remoteFocusId === null || remoteFocusId !== nodeId(session)) return false;
    const doc = session.field.element.ownerDocument;
    const focused = doc.activeElement;
    return focused !== null && inField(session, focused);
  };

  return {
    attach(doc) {
      const listen = <K extends string>(type: K, listener: (event: never) => void) =>
        doc.addEventListener(type, listener as EventListener, true);
      const unlisten = (type: string, listener: (event: never) => void) =>
        doc.removeEventListener(type, listener as EventListener, true);
      const pairs: Array<[string, (event: never) => void]> = [
        ["focusin", onFocusIn],
        ["focusout", onFocusOut],
        ["keydown", onKeyDown],
        ["keyup", onKeyUp],
        ["beforeinput", onBeforeInput],
        ["input", onInput],
        ["compositionstart", onCompositionStart],
        ["compositionend", onCompositionEnd],
        ["paste", onPaste],
        ["mousedown", onPress],
        ["touchstart", onPress],
        ["touchend", onPress],
        ["touchcancel", onPress],
        ["touchend", onTap],
        ["mousedown", onPressElsewhere],
        ["touchend", onPressElsewhere],
      ];
      for (const [type, listener] of pairs) listen(type, listener);
      doc.addEventListener("selectionchange", onSelectionChange);
      return () => {
        for (const [type, listener] of pairs) unlisten(type, listener);
        doc.removeEventListener("selectionchange", onSelectionChange);
        if (current !== null && current.field.element.ownerDocument === doc) current = null;
      };
    },
    owns: (target) => active() && hybridFieldElement(target) !== null,
    localPress: localPressAt,
    remoteFocus(focus) {
      remoteFocusId = focus === null || !focus.editable ? null : focus.id;
    },
    pageMutation(ids) {
      const session = current;
      if (!active()) return;
      if (session === null || session.field.kind !== "editable") {
        lab?.changes.push(`page mutation: no session`);
        return;
      }
      if (options.nodeFor === undefined) return;
      const host = session.field.element;
      // Nodes this replay never got (or lost) are known by the ids once seen inside it.
      const touched = ids.some((id) => {
        if (hostIds.has(id)) return true;
        const node = options.nodeFor!(id);
        return node !== null && (node === host || host.contains(node));
      });
      if (!touched) return;
      if (mutationTimer !== null) {
        mutationAgain = true;
        return;
      }
      let tries = 0;
      const check = () => {
        mutationTimer = null;
        if (current !== session) return;
        // Asked for once every input is acknowledged and the person is not mid-edit.
        if (!idle()) {
          if (++tries < 20) mutationTimer = setTimer(check, MUTATION_CHECK_MS);
          else lab?.changes.push(`page mutation: never idle`);
          return;
        }
        const asked = verify(session);
        lab?.changes.push(`page mutation: reconcile ${asked}`);
        if (mutationAgain) {
          mutationAgain = false;
          tries = 0;
          mutationTimer = setTimer(check, MUTATION_CHECK_MS);
        }
      };
      mutationTimer = setTimer(check, MUTATION_CHECK_MS);
    },
    pageValue(id, text) {
      const session = current;
      if (!active() || session === null || session.field.kind !== "value") return false;
      if (id < 0 || nodeId(session) !== id) return false;
      session.pageValue = text;
      if (isPasswordField(session.field.element)) {
        // The stream masks a password: only its emptying is the page's own change.
        if (text !== "") {
          session.pageValue = undefined;
          return true;
        }
      }
      scheduleSync();
      return true;
    },
    settled(ack) {
      if (!active()) return;
      if (ack.final && !ack.fenced) dispatchUntil = now() + DISPATCH_WAIT_MS;
      if (ack.mode === "page") lastAck = ack;
      const tab = options.tab();
      if (ack.mode === "page" && tab !== null && options.outstanding(tab) === 0)
        settleCleared(ack.edit);
      const session = current;
      if (session === null) return;
      if (tab === null || options.outstanding(tab) > 0) return;
      syncPage();
      // An editing host whose replay text differs from the page's: its copy is asked for.
      const edit = ack.mode === "page" ? ack.edit : undefined;
      if (
        ack.final &&
        session.field.kind === "editable" &&
        edit !== undefined &&
        edit !== null &&
        edit.node === nodeId(session) &&
        edit.hash !== "" &&
        idle() &&
        !(mark !== null && mark.cleared && mark.session === session) &&
        (editHash(session.field.text()) !== edit.hash || session.native)
      ) {
        // The same text, edited here natively, is in nodes of this browser's making: the page's
        // own nodes are taken, so that its later changes (a clear after sending) apply here.
        const asked = options.reconcile?.() === true;
        lab?.changes.push(`reconcile ${asked}`);
      }
    },
    replayApplied() {
      if (!active() || current === null || current.field.kind !== "editable") return;
      settlePending(current);
      syncPage();
    },
    patched() {
      if (!active()) return;
      const session = watched();
      lab?.changes.push(`patched ${session?.field.text().length ?? -1}`);
      if (session !== null && session.field.kind === "editable") rememberIds(session);
      if (session !== null && mark !== null && mark.cleared && mark.session === session) {
        // The page's copy is here now: it decides whether Enter's text was sent.
        const shown = session.field.text();
        const m = mark;
        if (shown === m.local) {
          mark = null;
          if (releaseTimer !== null) clearTimer(releaseTimer);
          releaseTimer = null;
          session.model = {
            text: shown,
            anchor: Math.min(shown.length, session.localSel.anchor),
            head: Math.min(shown.length, session.localSel.head),
          };
          session.selKnown = false;
          lab?.changes.push(`patched: sent and cleared ${shown.length}`);
        } else if (shown === m.sent + m.local) {
          // Kept: it is shown again, an ordinary mark from here.
          const shift = (offset: number) => offset + m.sent.length;
          session.localSel = {
            anchor: shift(session.localSel.anchor),
            head: shift(session.localSel.head),
          };
          m.local = shown;
          m.localEnd = m.sent.length;
          m.cleared = false;
          lab?.changes.push(`patched: kept ${m.sent.length}`);
        }
      }
      const check = releaseCheck;
      releaseCheck = false;
      if (
        check &&
        session !== null &&
        mark !== null &&
        mark.session === session &&
        mark.deferred &&
        session.field.text() === session.model.text
      ) {
        // The page still holds the sent text: the edits of it that waited are shown and sent.
        session.native = false;
        session.field.write(mark.local, session.localSel);
        release(session);
        return;
      }
      if (session !== null && session.field.kind === "editable") {
        session.native = false;
        // The patch puts the caret back by its distance from the end: the person's goes back.
        if (
          session === current &&
          !session.composing &&
          session.field.text() === localText(session)
        )
          session.field.write(session.field.text(), session.localSel);
      }
      syncPage();
    },
    idle,
    flush() {
      if (!active() || current === null) return;
      commit(current, true);
    },
    carry(target, text) {
      if (!active()) return false;
      const session = sessionAt(target);
      if (session === null || session.composing) return false;
      // Nothing typed since, every input acknowledged: the replay shows the page's field already.
      if (text === "" && idle()) return true;
      pageHolds(session, text);
      lab?.changes.push(`carried ${text.length}`);
      return true;
    },
    handOver(gone, target) {
      if (!active()) return false;
      const from = sessions.get(gone as HTMLElement);
      if (from === undefined || !from.pending) return false;
      from.pending = false;
      const session = sessionAt(target);
      if (session === null || session.composing) return false;
      const text = from.model.text.slice(from.pendingFrom);
      pageHolds(session, text);
      lab?.changes.push(`handed over ${text.length}`);
      return true;
    },
    model() {
      const session = current;
      if (session === null) return null;
      return { ...session.model, selKnown: session.selKnown, nodeId: nodeId(session) };
    },
    local: () => current?.field.read() ?? null,
    dispose() {
      if (disposed) return;
      const tab = options.tab();
      if (tab !== null)
        for (const down of forwarded.values())
          options.send(keyMessage(tab, "up", down.key, down.code, eventMods(down)));
      forwarded.clear();
      disposed = true;
      if (selectionTimer !== null) clearTimer(selectionTimer);
      if (syncTimer !== null) clearTimer(syncTimer);
      if (pollTimer !== null) clearTimer(pollTimer);
      if (mutationTimer !== null) clearTimer(mutationTimer);
      current = null;
    },
  };
}
