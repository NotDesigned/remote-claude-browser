/**
 * How a person types in page mode. They edit the replay's own text field natively, so the device's
 * caret, selection handles, long-press menus, copy and paste, autocorrect, dictation and IME work
 * as in any field; what reaches the page is trusted keys and Input.insertText, each with an input
 * sequence number, never the field's whole text and never execCommand in the page. No other code
 * sends the keys or text of a text field here (hybridFieldElement in keys.ts says what one is); for
 * one the replay does not show, a hidden keyboard does (px-ime.ts).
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
 * go to the page as keys, after every edit before them. So do Up and Down, which also move the caret
 * here: the page may have a menu or a history for them, and wherever they take its caret, it follows
 * the one here.
 *
 * Convergence. While the page has not acknowledged everything sent, its changes to the field are
 * held back: a text input's or textarea's replay value is taken over only here (pageValue), an
 * editing host's mutations by the echo filter (pipeline/echo.ts). Once every input is
 * acknowledged and the person is not mid-edit, the page's field is the truth: what it changed by
 * itself (cleared after sending, an input rule, autocomplete) is shown, the caret mapped through
 * the change, and the model becomes the page's text.
 *
 * Enter. The page's change wins, but what the person typed after Enter stays: it went to the page
 * as input after Enter. When the page took the sent text away and holds only part of what was typed
 * after it (it cleared after some of it had landed), that text is typed into the cleared field
 * again, and nothing else: the sent text is never typed again. Whether Enter sends or breaks the
 * line only the page knows, and typing goes on meanwhile: the field here shows at once what Enter
 * did in it the last time (Session.enter), and the first acknowledgement after Enter puts that right
 * (settleEnter), however much was typed since and is still on its way.
 */
import {
  normalizeEditableText,
  editHash,
  Mod,
  type CaretPlace,
  type EditState,
  type RemoteFocus,
  type TabId,
  type InputUp,
} from "@mirror/protocol";
import { eventMods, isPasteShortcut, keyEventMessage, keyMessage, sendKeyPress } from "./encode";
import {
  CARET_KEYS,
  collectSubtreeNodeIds,
  hybridFieldElement,
  isImePlaceholderKey,
  pastedFiles,
  type EditableFocus,
} from "./keys";
import { isElement } from "./pointer";
import type { SettledAck } from "./input-seq";
import { sameField, type RebuildRestoreHook } from "../rebuild-restore";
import { menuOpenFor, pressSends, SEND_CONTROLS, sendBlockedFor } from "./page-controls";
import { domField, type HybridField } from "./hybrid-field";
import {
  brokenLines,
  commonEnds,
  fromNearerEnd,
  holds,
  mapSel,
  planHybridEdit,
  restoreOps,
  walkOps,
  walkStart,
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
/** Texts of an editing host that an undo or a redo may bring back. */
const TEXTS_KEPT = 200;
/** Decisions the inputlab keeps, newest last. */
const LAB_CHANGES = 200;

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
  /** This viewer drives. */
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
    /** Enter went out, and may have sent the field. */
    sent(focus: EditableFocus): void;
  };
  /**
   * The page's caret was walked from this offset of the field to the person's: where that line is out
   * of sight here, the page's browser scrolled to it first.
   */
  passed?(field: HybridField, offset: number): void;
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
   * this browser made). `lines`: those it put another line into.
   */
  pageMutation(ids: readonly number[], lines?: readonly number[]): void;
  /** A text field's value in the page's stream (rrweb Input): true when hybrid input takes it. */
  pageValue(nodeId: number, text: string): boolean;
  /** An acknowledgement of the active tab settled. */
  settled(ack: SettledAck): void;
  /**
   * The replay is about to play some of the page's stream. What this returns, called after it, puts
   * the person's caret back where the page has put other nodes with the same text under it, and takes
   * out what was put here in place of what the page has put there now.
   */
  playing(): () => void;
  /** The replay applied more of the page's stream. */
  replayApplied(): void;
  /** The focused editing host was patched from the page's copy. */
  patched(): void;
  /** Nothing sent is unacknowledged and the person is not in the middle of an edit. */
  idle(): boolean;
  /** An IME's composition is open, with letters that have not gone out (flush sends them). */
  composing(): boolean;
  /** Sends what is edited and not sent yet, an open composition's text too (a press elsewhere). */
  flush(): void;
  /**
   * What is here where the page's picture was pressed, which is no field: it may send the field. Whether
   * it does, by what it says of itself, and typing goes on where it is.
   */
  pressed(target: Element): boolean;
  /**
   * The text the page's field holds, as the page's: what was typed after sending (maybe nothing),
   * carried into the field the page mounted in place of the one it sent from (focus-follow.ts).
   * Never sent. An editing host waits for its replay to show it (pending), however much of it
   * shows yet, and what is typed meanwhile goes to the page only.
   */
  carry(target: Element, text: string): void;
  /**
   * The page put `target` in place of `gone`. While `gone` still waited for the page's text (carry),
   * what was typed into the page's field since the last Enter is the page's text of `target` now,
   * and `target` waits in turn. Where nothing was sent from `gone`, the person goes on in `target`
   * with their text and caret, as what they typed last is still on its way to it. False when neither
   * is so.
   */
  handOver(gone: Element, target: Element): boolean;
  /**
   * The field being edited goes on through a rebuild of its page: the snapshot may lack what was
   * typed last, which the page has, or will have, at the caret the model says.
   */
  restoreHook: RebuildRestoreHook<{ session: Session; id: number }>;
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
  /** The page had time to move its caret, unseen here: an IME composes, or it wrote its text anew. */
  composed: boolean;
  /**
   * The person edited the field since the last commit (an input event of theirs came): only then
   * does a difference from the model become an edit sent to the page. Any other difference is the
   * page's, applied by the replay (dictation, a late clear, a mask over a password).
   */
  dirty: boolean;
  /** An editing host holds nodes this browser made (native edits) since its last patch. */
  native: boolean;
  /** The key pressed just before; `event` is null for one made here (lineBreak). */
  lastKey: { key: LastKey; event: KeyboardEvent | null } | null;
  /** Value fields: the page's value as its stream last told it, held back while typing. */
  pageValue: string;
  /** An edit was sent since: the page is taken to hold what it made, unless it went elsewhere. */
  unheard: boolean;
  /** The model's texts before this one, newest last; `undone`: the page is asked for one of them. */
  texts: string[];
  undone: boolean;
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
  /** Enter picked from a menu of the page's last, whose copy of the field has not come since. */
  picked: boolean;
  /**
   * What the last Enter did that the page has told of: the next is taken to do the same. Until one has,
   * a text area is taken to break its line, as it does by itself, and an editing host to send.
   */
  enter: "breaks" | "sends" | undefined;
  /** The number of the last input that breaks a line there. */
  broke: number;
  /** Up or Down was the last key: the page may have a menu open that says nothing of itself. */
  arrowed: boolean;
  /** And what it did to the caret here has not been looked at. */
  arrowing: boolean;
}

/**
 * Enter, or a press on a button, may have sent the field: until the page shows what it did, the
 * text it held (`sent`, the model's text then) is kept apart. What is typed after it is sent as
 * usual; an edit of the sent text itself waits (`deferred`): if the page cleared the field, it
 * edits a message that is gone and is dropped, else it is sent once the page is known to have
 * kept the text (it broke a line, or RELEASE_MS passed; in a single-line field, a form's, once it
 * acknowledged Enter), or before what the person does next (settleWaiting).
 */
interface EnterMark {
  session: Session;
  sent: string;
  /** Where the sent text ends in the field here; what follows was typed after Enter. */
  localEnd: number;
  /** The field here at the last edit. */
  local: string;
  /** The text before Enter's place in it, and after, where each Enter not told of yet broke a line. */
  around: [string, string];
  /**
   * `shown`: the sent text is still in the field here, untouched. `deferred`: and an edit of it
   * waits. `cleared`: an editing host was emptied here at once (clearSent) and shows only what was
   * typed after Enter (`localEnd` 0), as the page will once it has sent. Typing on in a composition
   * then never needs the page's clear written under it: the page's acknowledgement says when it
   * cleared, and only the model changes. If the page kept the text, it is shown again. `broken`: Enter
   * is known to break the line here, or there was no text to send, and the field is edited like any
   * other, unless the page says that it did send.
   */
  state: "shown" | "deferred" | "cleared" | "broken";
  /**
   * What may have sent it: Enter, a control that says it sends, or another control, which may have
   * opened a menu as well. When the person has pressed something since that sends nothing (`past`) and
   * the page still holds the text, that one did not send, and what the page does later is its own doing.
   */
  by: "enter" | "send" | "control" | "past";
  /**
   * What the page holds once it has taken the input so numbered, oldest first: `broken` where Enter
   * broke the line, `typed` where the text was sent (null for input from before the last Enter).
   */
  steps: { iseq: number; broken: string; typed: string | null }[];
  /**
   * The page has put a line into the editing host since: its report does not tell of an empty one.
   * `doubtful`: a line typed before was still on its way, whose it may be.
   */
  line: boolean;
  doubtful: boolean;
}

/** Keys a page menu attached to the field takes while it is open. */
const MENU_KEYS = new Set(["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"]);
const NATIVE_SHORTCUTS = new Set(["a", "c", "insert", "x", "y", "z"]);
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

const sameSel = (a: Sel, b: Sel) => a.anchor === b.anchor && a.head === b.head;
const moveSel = (sel: Sel, by: number): Sel => ({
  anchor: Math.max(0, sel.anchor + by),
  head: Math.max(0, sel.head + by),
});
/** What was typed after the text that Enter may have sent. */
const typedAfter = (m: EnterMark) => m.local.slice(m.localEnd);

export function createHybridInput(options: HybridInputOptions): HybridInput {
  const now = options.now ?? (() => performance.now());
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as number));
  const fieldFor = options.fieldFor ?? domField;
  const lab = options.lab;
  const sessions = new WeakMap<Element, Session>();
  /** Fields edited since everything sent was last acknowledged (settleLeft). */
  const edited = new Set<Session>();
  let current: Session | null = null;
  let remoteFocusId: number | null = null;
  let mark: EnterMark | null = null;
  let releaseTimer: unknown = null;
  let mutationTimer: unknown = null;
  /** A page change of the editor came while its check was waiting: check once more after. */
  let mutationAgain = false;
  /** Recorder ids seen inside the editing host being edited (its page changes name them). */
  let hostIds = new Set<number>();
  /** A patch was asked for to see whether edits of the sent text that waited can go. */
  let releaseCheck = false;
  /** When the person last pressed or typed in the field being edited. */
  let personAt = Number.NEGATIVE_INFINITY;
  /** That field: focus may be taken to another without them (focus-follow.ts). */
  let personIn: Element | null = null;
  let touching = false;
  /** When the page's own change to the field was last shown here. */
  let lastPageAt = Number.NEGATIVE_INFINITY;
  let selectionTimer: unknown = null;
  let syncTimer: unknown = null;
  /** The newest final ack the page fenced, for the field's selection. */
  let lastAck: SettledAck | null = null;
  /** The last ack could not be fenced: the stream may not have the page's value yet. */
  let dispatchUntil = Number.NEGATIVE_INFINITY;
  const forwarded = new Map<string, KeyboardEvent>();
  /**
   * A key went down without its name (an IME's placeholder). Some Android keyboards (Sogou, Baidu)
   * name Enter only as it comes up; in a single-line field nothing else tells of it. A composition
   * since then means that Enter only confirmed its text.
   */
  let unnamedKey: { composed: boolean } | null = null;
  let disposed = false;
  /** The field in which the person last did an undo or a redo: until they do more, its caret is the page's. */
  let undoing: Session | null = null;
  /**
   * A button that sends was pressed on the page's picture, after this input, and typing goes on here. In
   * the page the button may keep the focus, and would take the keys. Text goes in where the page's
   * selection is all the same, which is still in the field, and brings the focus back there.
   */
  let sentFrom: { session: Session; after: number } | null = null;
  /** The field that last told what Enter does in it: a page mounts its composer anew now and then. */
  let learned: { element: HTMLElement; enter: "breaks" | "sends" } | null = null;

  const active = () => !disposed && options.active();
  /** A decision for the inputlab: lengths, never the text. */
  const note = (change: string) => {
    if (lab === undefined) return;
    lab.changes.push(change);
    if (lab.changes.length > LAB_CHANGES) lab.changes.shift();
  };
  const nodeId = (session: Session) => options.getNodeId(session.field.element);
  /**
   * A selection move is the person's: they pressed or typed in the field lately, and the page has
   * not changed the field since (its change, applied here, moves the caret too: dictation).
   */
  const engaged = () =>
    personIn === current?.field.element &&
    personAt >= lastPageAt &&
    (touching || now() - personAt < ENGAGED_MS);
  const personActs = (field: Element) => {
    personAt = now();
    personIn = field;
  };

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
    const m = apartIn(session);
    if (m !== null) {
      // Where the edit began: an autocorrect ends after the text it changed, a Backspace at the
      // end of the sent text deletes into it.
      const at = session.before ?? session.field.read();
      const from = Math.min(at.anchor, at.head);
      if (from < m.localEnd) return;
      if (
        from === m.localEnd &&
        at.anchor === at.head &&
        inputType !== undefined &&
        /^delete.*Backward$/.test(inputType)
      )
        return;
    }
    holdEcho(session);
  };

  /** The mark, if it is about this field. */
  const markOf = (session: Session): EnterMark | null =>
    mark !== null && mark.session === session ? mark : null;
  /** The same, where the text that may be sent is kept apart from what is typed. */
  const apartIn = (session: Session): EnterMark | null => {
    const m = markOf(session);
    return m?.state === "broken" ? null : m;
  };
  /** Where the person has their caret by now, in the text that they left. */
  const lookAtCaret = (session: Session) => {
    const { text, anchor, head } = session.field.read();
    if (text === localText(session)) session.localSel = { anchor, head };
  };
  /** What Enter may have sent is known now, or no longer matters. */
  const dropMark = () => {
    mark = null;
    if (releaseTimer !== null) clearTimer(releaseTimer);
    releaseTimer = null;
  };

  /**
   * Where the page's caret is as far as this viewer knows, for the gateway to see to (CaretPlace).
   * Undefined when it is not known: what is sent then starts from an end of the text itself.
   */
  const caretPlace = (session: Session): CaretPlace | undefined => {
    const { text, anchor, head } = session.model;
    // A password's hash is never told.
    if (!session.selKnown || anchor !== head || session.field.password) return undefined;
    return { hash: editHash(text), at: head, ...fromNearerEnd(text, head) };
  };

  /** Enter going down in this field, which it names: another's value may still be on its way. */
  const enterMessage = (session: Session, tab: TabId, mods: number) => {
    const down = keyMessage(tab, "down", "Enter", "Enter", mods);
    const node = nodeId(session);
    return node < 0 ? down : { ...down, expect: { node } };
  };

  /** Sends the ops, the first at `place`; false when any of them was not sent. */
  const sendOps = (
    session: Session,
    ops: readonly HybridOp[],
    keyEvent: KeyboardEvent | null,
    { walk = false, place }: { walk?: boolean; place?: CaretPlace | undefined } = {},
  ) => {
    const tab = options.tab();
    if (tab === null) return false;
    let sent = true;
    let caret = place;
    const send = (message: InputUp) => {
      if (!options.send(caret === undefined ? message : ({ ...message, caret } as InputUp)))
        sent = false;
      caret = undefined;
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
        const mods = op.shift ? Mod.Shift : 0;
        send(enterMessage(session, tab, mods));
        session.broke = options.lastStamped(tab);
        send(keyMessage(tab, "up", "Enter", "Enter", mods));
        if (lab && !op.shift) lab.enters += 1;
      } else if (op.t === "char" && keyEvent !== null && sentFrom?.session !== session) {
        const mods = eventMods(keyEvent);
        send(keyMessage(tab, "down", keyEvent.key, keyEvent.code, mods, op.text));
        send(keyMessage(tab, "up", keyEvent.key, keyEvent.code, mods));
      } else {
        send({ t: "text", tab, insert: op.text });
        if (op.text.includes("\n")) session.broke = options.lastStamped(tab);
        if (lab) lab.inserts += 1;
      }
    }
    if (lab) {
      lab.ops += ops.length;
      if (!sent) lab.undelivered += 1;
    }
    return sent;
  };

  /** The page's field is taken to hold `next` from now on. */
  const setModel = (session: Session, next: FieldState) => {
    const { model, texts } = session;
    session.model = next;
    if (session.field.kind !== "editable" || model.text === next.text) return;
    if (texts.push(model.text) > TEXTS_KEPT) texts.shift();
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
        composed: false,
        dirty: false,
        native: false,
        lastKey: null,
        pageValue: read.text,
        unheard: false,
        texts: [],
        undone: false,
        localSel: { anchor: read.anchor, head: read.head },
        pending: false,
        pendingFrom: 0,
        picked: false,
        enter: learned && sameField(learned.element, element) ? learned.enter : undefined,
        broke: 0,
        arrowed: false,
        arrowing: false,
      };
      sessions.set(element, session);
    } else if (!session.composing && session.field.text() !== localText(session)) {
      // The page changed the field while it was not being edited here: that is its text now.
      const read = session.field.read();
      setModel(session, read);
      session.localSel = { anchor: read.anchor, head: read.head };
      session.pageValue = read.text;
      session.unheard = false;
    }
    // Focus came to the field: what brought it (a press, Tab, the page) put the page's caret there.
    session.selKnown = false;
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

  /** Nodes this replay never got (or lost) are known by the ids once seen inside the host. */
  const isWithin = (host: HTMLElement, id: number) => {
    if (hostIds.has(id)) return true;
    const node = options.nodeFor?.(id) ?? null;
    return node !== null && (node === host || host.contains(node));
  };

  /** The person is in the middle of an edit: their text has not all been planned. */
  const personDirty = (session: Session) => session.composing || session.before !== null;
  /** The field's text here as the person last left it (the model's, but for edits that wait). */
  const localText = (session: Session) => markOf(session)?.local ?? session.model.text;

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
    session.selKnown = sendOps(session, ops, lastKey?.event ?? null);
    setModel(session, target);
    session.localSel = { anchor: target.anchor, head: target.head };
    if (lab) lab.edits += 1;
    return true;
  };

  /** The page's field holds `text`, typed into it as the keys came: its caret is after them. */
  const pageHolds = (session: Session, text: string) => {
    const end = { anchor: text.length, head: text.length };
    setModel(session, { text, ...end });
    session.localSel = end;
    session.selKnown = true;
    session.dirty = false;
    session.before = null;
    session.pendingFrom = 0;
    session.unheard = true;
    if (session.field.kind === "value") session.field.write(text, end);
    // An editing host's replay gets them from the page, in nodes of its own, maybe in deltas
    // played already: written here as well, they would show twice and take the caret along.
    else session.pending = true;
  };

  /**
   * In an editing host that was emptied here (clearSent), or whose text Enter had the page write anew
   * (from a menu), the page's changes find other nodes than they were made in. What they leave may be no one's text, half of it there twice: it
   * goes, and the page's word (settleEnter) or its copy says what the field holds.
   */
  const dropMixed = (session: Session, text: string): boolean => {
    if (session.field.kind !== "editable") return false;
    const edit = pageFocus();
    const told = edit?.node === nodeId(session) && edit.hash !== "" ? edit.hash : null;
    if (told === editHash(text)) return false;
    if (markOf(session)?.state !== "cleared" && !(session.picked && told !== null)) return false;
    session.field.write(localText(session), session.localSel);
    return true;
  };

  /**
   * The field holds other text than the model while the person is not editing: the page's change,
   * applied by the replay. Taken as the page's before the person's next edit is planned.
   */
  const adoptDrift = (session: Session) => {
    // What a pending field shows lags the page: its text is the model's.
    if (session.composing || session.pending) return;
    const text = session.field.text();
    if (text === localText(session) || dropMixed(session, text)) return;
    pageChanged(session, text, idle(), true);
    if (lab) lab.adopted += 1;
  };

  /**
   * Up or Down has moved the caret here by now, and the page's as far, unless its lines are others: the
   * gateway looks at the next edit (CaretPlace), and the page's acknowledgement says.
   */
  const takeArrow = (session: Session) => {
    if (!session.arrowing) return;
    session.arrowing = false;
    const local = session.field.read();
    if (local.text !== session.model.text) {
      session.selKnown = false;
      return;
    }
    session.model = local;
    session.localSel = { anchor: local.anchor, head: local.head };
    session.composed = true;
  };

  const captureBefore = (session: Session) => {
    if (session.before !== null) return;
    adoptDrift(session);
    session.before = session.field.read();
  };

  /** Moves the page's selection to `to`, from the model's (`place`); true when that took a press. */
  const walk = (session: Session, to: Sel, place?: CaretPlace) => {
    const { text, head } = session.model;
    const ops = walkOps(text, session.selKnown ? session.model : null, to);
    setModel(session, { ...session.model, anchor: to.anchor, head: to.head });
    session.selKnown = true;
    if (ops.length === 0) return false;
    if (lab) lab.walks += 1;
    if (!sendOps(session, ops, null, { walk: true, place })) session.selKnown = false;
    const start = walkStart(ops, text, head);
    if (start !== null) options.passed?.(session.field, start);
    return true;
  };

  /**
   * Text typed where Enter was pressed, inside the text it may have sent, edits none of it: the
   * page's caret is there still, after the line it broke or in the field it cleared.
   */
  const typedAtEnter = (session: Session, m: EnterMark, before: FieldState, after: FieldState) =>
    session.selKnown &&
    m.local === session.model.text &&
    sameSel(before, session.model) &&
    before.anchor === before.head &&
    before.head < m.localEnd &&
    before.head < after.head &&
    after.text === replaceSelection(before, after.text.slice(before.head, after.head)).text;

  /** Plans and sends the person's edit of the field since the model. */
  const commit = (session: Session, flush = false) => {
    if (session.composing && !flush) return;
    if (!session.dirty && !session.composing) {
      // Nothing of the person's: what differs is the page's.
      session.before = null;
      session.lastKey = null;
      adoptDrift(session);
      return;
    }
    session.dirty = false;
    // One that goes on (flush) may still outlast a move of the page's caret.
    const composed = session.composed;
    session.composed = session.composing;
    if (!session.composing) session.field.tidy?.();
    const next = session.field.read();
    const marked = markOf(session);
    const previous = marked === null ? session.model.text : marked.local;
    const before =
      session.before !== null && session.before.text === previous ? session.before : null;
    session.before = null;
    const lastKey = session.lastKey;
    session.lastKey = null;
    session.localSel = { anchor: next.anchor, head: next.head };
    // Nothing goes to the page, and no acknowledgement comes: what it changed meanwhile shows now.
    if (next.text === previous) return scheduleSync();
    if (options.tab() === null) return;
    if (
      marked !== null &&
      ((marked.state === "broken" &&
        commonEnds(marked.local, next.text).prefix < marked.localEnd) ||
        (before !== null && typedAtEnter(session, marked, before, next)))
    )
      dropMark();
    const m = markOf(session);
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
        m.state = "deferred";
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
      if (target.text === session.model.text) return scheduleSync();
    }
    let place = composed ? caretPlace(session) : undefined;
    if ((!session.selKnown || !sameSel(from, session.model)) && walk(session, from, place))
      place = undefined;
    const ops = planHybridEdit(
      { text: session.model.text, anchor: from.anchor, head: from.head },
      target,
      lastKey?.key ?? null,
    );
    const sent = sendOps(session, ops, lastKey?.event ?? null, { place });
    setModel(session, target);
    session.selKnown = sent;
    session.native = true;
    session.unheard = true;
    edited.add(session);
    if (lab) lab.edits += 1;
    holdEcho(session);
    if (m !== null) noteStep(m);
    if (lastKey?.key.key === "Enter" && !lastKey.key.shift)
      markSent(session, "enter", { broken: true });
  };

  /**
   * The page kept the text Enter sent (it did not send it): edits of it that waited go now, and
   * the field is the person's again.
   */
  const release = (session: Session | null) => {
    const m = mark;
    dropMark();
    if (m === null || m.state !== "deferred" || session !== m.session) return;
    session.before = null;
    session.dirty = true;
    commit(session, true);
  };
  /** Edits that waited are given up, and the field shows what the page was sent. */
  const dropWaiting = (session: Session) => {
    const m = markOf(session);
    if (m?.state !== "deferred") return;
    dropMark();
    const typed = m.local.slice(m.localEnd);
    const caret =
      session.model.text.length -
      typed.length +
      Math.max(0, Math.min(typed.length, session.localSel.head - m.localEnd));
    session.field.write(session.model.text, { anchor: caret, head: caret });
    session.localSel = { anchor: caret, head: caret };
  };
  /**
   * What the person does next is about what they see: before Enter, a press elsewhere or a key the
   * page handles, edits that waited go first. Where the page is not known to hold the text still
   * they are dropped, never sent to a field that may hold something else by now.
   */
  const settleWaiting = (session: Session) => {
    if (markOf(session)?.state !== "deferred") return;
    if (idle() && pageText(session) === session.model.text) release(session);
    else dropWaiting(session);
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
        if (mark.state === "cleared") {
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
        if (mark.state !== "deferred") {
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
    if (!decisive && markOf(session)?.state === "cleared") return false;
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
  /** Where the page's focus was after everything sent; undefined while that is not known. */
  const pageFocus = () => {
    const tab = options.tab();
    return tab !== null && lastAck?.iseq === options.lastStamped(tab) ? lastAck.edit : undefined;
  };
  /** The page's focus is not in the field: what was typed here last may have gone to another. */
  const elsewhere = (session: Session) => {
    const edit = pageFocus();
    // Below 0: in a frame the page cannot name.
    return edit === null || (edit !== undefined && edit.node >= 0 && edit.node !== nodeId(session));
  };
  /** Whether the page's report is of a field that holds this text. A password's says how long it is. */
  const reports = (edit: EditState, session: Session, text: string) =>
    session.field.password !== undefined
      ? edit.hash === "" && edit.len === text.length
      : edit.hash !== "" && edit.hash === editHash(text);
  /** Whether it is of all of this text: line breaks at the end are not in it, and have been `seen`. */
  const isAll = (edit: EditState, text: string, seen = false) =>
    edit.hash === editHash(text) && (seen || normalizeEditableText(text).length === text.length);
  /** The page took none of what was typed: its field still holds what it held before. */
  const refused = (session: Session) => {
    const edit = pageFocus();
    return edit?.node === nodeId(session) && reports(edit, session, session.pageValue);
  };
  /**
   * What an undo left in the page's editing host, where the page's report of it is of a text the field
   * had before. The page's copy, which this replay may need, can be a second away.
   */
  const undoneText = (session: Session) => {
    const edit = session.undone ? pageFocus() : null;
    if (!edit || edit.node !== nodeId(session) || reports(edit, session, session.model.text))
      return;
    return [...session.texts].reverse().find((text) => reports(edit, session, text));
  };
  /** The page's text of the field as this replay last showed it. */
  const pageText = (session: Session) =>
    session.field.kind === "value"
      ? session.unheard && !elsewhere(session) && !refused(session)
        ? session.model.text
        : (session.field.password?.streamed(session.pageValue, session.model.text) ??
          session.pageValue)
      : session.field.text() === localText(session)
        ? (undoneText(session) ?? session.model.text)
        : session.field.text();

  /** Sends a moved selection: arrows from the model's to the person's. */
  const syncSelection = (session: Session) => {
    takeArrow(session);
    if (session.composing || apartIn(session) !== null) return;
    adoptDrift(session);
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

  /** What the next Enter in the field will do, as far as this one tells. */
  const learnEnter = ({ session, by }: EnterMark, did: "breaks" | "sends") => {
    if (by !== "enter") return;
    session.enter = did;
    learned = { element: session.field.element, enter: did };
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
    const own = m?.session === session ? m : null;
    // The person's caret, where it is in the model's text, which has none of an edit that waits.
    const inModel = (offset: number) =>
      own === null
        ? offset
        : Math.max(
            own.state === "deferred" ? own.sent.length : 0,
            offset - own.localEnd + own.sent.length,
          );
    const personSel = {
      anchor: inModel(session.localSel.anchor),
      head: inModel(session.localSel.head),
    };
    const broken = brokenLines(old, page, personSel);
    // About to edit: the caret is where the person put it in what the field shows now.
    const sel = keepCaret ? session.field.read() : (broken ?? mapSel(old, page, personSel));
    let wanted: string | null = null;
    let caret = 0;
    const typed = own === null ? "" : typedAfter(own);
    if (m !== null && holds(typed, page)) {
      // The page holds nothing but (part of) what was typed after Enter: it took the sent text
      // away, and edits of it that waited go with it.
      caret = Math.max(0, Math.min(typed.length, session.localSel.head - m.localEnd));
      if (restore && typed.trim() !== "" && page !== typed) wanted = typed;
      learnEnter(m, "sends");
      dropMark();
    } else if (own !== null && broken !== null) {
      // Enter sent nothing: the text is the person's to edit again.
      learnEnter(own, "breaks");
      dropMark();
    } else if (own !== null) {
      // The page changed its field otherwise (a rewrite, or text this replay showed stale): its
      // text wins, and stays apart from what follows it. Edits that waited are dropped (they
      // were planned against text the page does not hold).
      // Only what the person typed after Enter is theirs; the rest is the page's (its late
      // text included), and never typed again.
      const sent = typed !== "" && page.endsWith(typed) ? page.slice(0, -typed.length) : page;
      mark =
        sent.trim() === ""
          ? null
          : {
              ...{ session, sent, localEnd: sent.length, local: page, state: "shown" as const },
              ...{ by: own.by, around: [sent, ""] as [string, string], steps: [] },
              ...{ line: false, doubtful: false },
            };
    } else if (m !== null) mark = null;
    note(
      `${old.length}->${page.length} mark=${m === null ? "none" : own !== null ? "own" : "orphan"} restore=${restore} wanted=${wanted?.length ?? "-"}`,
    );
    if (!keepCaret) session.field.write(page, sel);
    setModel(session, { text: page, anchor: sel.anchor, head: sel.head });
    session.localSel = { anchor: sel.anchor, head: sel.head };
    // Where the page's caret went with its own change is not known (an acknowledgement says).
    session.selKnown = false;
    session.pageValue = page;
    session.unheard = false;
    if (lab) lab.pageApplied += 1;
    lastPageAt = now();
    if (wanted === null) return;
    const ops = restoreOps(page, session.selKnown ? session.model : null, wanted, caret);
    if (ops === null) return;
    const sent = sendOps(session, ops, null);
    session.field.write(wanted, { anchor: caret, head: caret });
    setModel(session, { text: wanted, anchor: caret, head: caret });
    session.localSel = { anchor: caret, head: caret };
    session.selKnown = sent;
    session.unheard = true;
    if (lab) lab.restores += 1;
    session.native = true;
    holdEcho(session);
  };

  /** The page's caret, from its acknowledgement, where it reports this field and this text. */
  const pageCaret = (session: Session, text: string): Sel | null => {
    const edit = pageFocus();
    if (
      edit === undefined ||
      edit === null ||
      edit.node !== nodeId(session) ||
      !reports(edit, session, text) ||
      // Offsets past a trailing line break are not reported.
      normalizeEditableText(text).length !== text.length
    )
      return null;
    return { anchor: edit.sel[0], head: edit.sel[1] };
  };

  /**
   * A field left with its last edits on their way may not be the one they went to: the page had
   * moved its focus on (for Tab, or by itself) before they came. It shows what the page has.
   */
  const settleLeft = () => {
    if (!idle() || pageFocus() === undefined) return;
    for (const session of edited) {
      if (session === current || session.field.element.isConnected === false) continue;
      if (session.field.kind === "editable") verify(session);
      else {
        const page = pageText(session);
        session.field.write(page, { anchor: page.length, head: page.length });
      }
    }
    edited.clear();
  };

  /** With nothing outstanding, the page's field is the truth: its changes show, its caret is known. */
  const syncPage = (copied = false) => {
    const session = watched();
    if (session === null || !active() || !idle()) return;
    if (now() < dispatchUntil) {
      scheduleSync(dispatchUntil - now());
      return;
    }
    takeArrow(session);
    if (session.pending) {
      settlePending(session);
      // Everything sent is acknowledged, so the replay shows the page: what differs is its own.
      session.pending = false;
    }
    if (session.field.element.isConnected === false) return;
    const page = pageText(session);
    if (!copied && page !== session.model.text && dropMixed(session, page)) {
      verify(session, true);
      return;
    }
    const pageSel = pageCaret(session, page);
    if (page !== session.model.text) {
      const moved = !sameSel(session.localSel, session.model);
      // Typing back what the page lost goes only where the person is, and the page's focus: what was
      // typed here may have gone to another field, which has it.
      pageChanged(session, page, session === current && !elsewhere(session));
      if (page !== session.model.text) return;
      // Where the person's typing left it, not moved since, their caret is where the page has it.
      if (pageSel !== null && !moved && markOf(session) === null) {
        session.field.write(page, pageSel);
        session.localSel = pageSel;
      }
    }
    const m = markOf(session);
    if (m !== null) {
      // The page kept it: a form's field, which Enter submits and leaves as it is, or a composer
      // beside a control that does not send.
      if (session.field.singleLine || (m.by === "past" && pageSel !== null)) release(session);
      return;
    }
    if (pageSel === null) return;
    if (session.selKnown && sameSel(pageSel, session.model)) return;
    setModel(session, { ...session.model, ...pageSel });
    session.selKnown = true;
    const local = session.field.read();
    if (local.text !== session.model.text || sameSel(local, pageSel)) return;
    if (undoing === session) {
      session.field.write(local.text, pageSel);
      session.localSel = pageSel;
      return;
    }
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
    settleWaiting(session);
    syncSelection(session);
    const tab = options.tab();
    if (tab === null) return false;
    options.send(keyEventMessage(tab, "down", event));
    forwarded.set(event.code || event.key, event);
    if (!keepsCaret) session.selKnown = false;
    return true;
  };

  /** Up or Down: also to the page, where it may do something else. */
  const sendArrow = (session: Session, event: KeyboardEvent) => {
    if (forwardKey(session, event, true)) session.arrowed = session.arrowing = true;
  };

  /** Enter (or Ctrl/Cmd+Enter): after every edit before it, with what the field shows. */
  const sendEnter = (session: Session, mods: number, event: KeyboardEvent | null) => {
    const menu = menuOpenFor(session.field.element) || session.arrowed;
    settleWaiting(session);
    const previous = markOf(session);
    // Cleared here: what was typed since is committed through it, behind the earlier text, and the
    // mark this Enter makes takes over (markSent).
    if (previous?.state !== "cleared") dropMark();
    commit(session, true);
    syncSelection(session);
    const tab = options.tab();
    if (tab === null) return;
    options.send(enterMessage(session, tab, mods));
    const iseq = options.lastStamped(tab);
    if (event !== null) forwarded.set(event.code || event.key, event);
    else options.send(keyMessage(tab, "up", "Enter", "Enter", mods));
    if (lab) lab.enters += 1;
    // Enter in a page menu picks from it: nothing is sent.
    if (menu) {
      session.arrowed = false;
      session.picked = true;
      if (lab) lab.menuKeys += 1;
      session.selKnown = false;
      return;
    }
    if ((mods & Mod.Shift) !== 0) return;
    // The echo filter knows the page's clear by what Enter may have sent.
    if (session.field.kind === "editable") options.echo?.sent(editableFocus(session));
    const breaks = mods === 0 && breaksLine(session) && session.field.text() === session.model.text;
    if (breaks) breakHere(session, true);
    markSent(session, mods === 0 ? "enter" : "send", { broken: breaks, iseq, previous });
    session.broke = iseq;
    // What the page's field holds after this Enter starts here (a pending field shows none of it).
    if (session.pending) session.pendingFrom = session.model.text.length;
    if (!breaks) clearSent(session);
  };

  /** Whether Enter is taken to break the line in the field, until the page has told. */
  const breaksLine = ({ field, enter }: Session) =>
    enter === undefined ? field.kind === "value" && !field.singleLine : enter === "breaks";
  /**
   * And the browser here makes that break: in a text area, not in an editing host (lineBreak), and not
   * while an edit waits, which goes first or not at all.
   */
  const breaksHere = (session: Session) =>
    session.field.kind === "value" && breaksLine(session) && markOf(session)?.state !== "deferred";

  /**
   * Undo and redo are the page's own in an editing host, whose editor often has a history of its own,
   * in which an undo made here would be one more edit, and in a password, whose characters only the
   * page knows. A text field's are made here: they show at once, and are edits like any other.
   */
  const pageUndoes = (session: Session) =>
    session.field.kind === "editable" || session.field.password !== undefined;

  /**
   * What the page's undo brings back shows when its text comes. What is typed before that goes in
   * where the undo left the page's caret, wherever the text here has it: in text just put back that is
   * no place the person chose, and of several in a row the last may find nothing left to undo.
   */
  const undo = (session: Session, redo: boolean) => {
    commit(session, true);
    settleWaiting(session);
    if (undoing !== session) syncSelection(session);
    undoing = session;
    const tab = options.tab();
    if (tab === null) return;
    // Its text says nothing any more of whether Enter sent it.
    dropMark();
    // As a keyboard names it: an editor may take a "z" with Shift for an undo.
    if (redo) sendKeyPress(options.send, tab, "Z", "KeyZ", Mod.Ctrl | Mod.Shift);
    else sendKeyPress(options.send, tab, "z", "KeyZ", Mod.Ctrl);
    const shown = session.field.read();
    setModel(session, shown);
    session.localSel = { anchor: shown.anchor, head: shown.head };
    session.selKnown = true;
    session.pending = false;
    session.unheard = false;
    // Put back here (undoneText), its text is in nodes of this browser's making.
    session.undone = session.native = true;
  };

  /** Shift+Enter in an editing host: sent as the key, a line break written here. */
  const lineBreak = (session: Session) => {
    commit(session, true);
    if (markOf(session) !== null) {
      // As an edit after Enter: committed like one.
      const at = session.field.read();
      session.before = at;
      session.dirty = true;
      const next = replaceSelection(at, "\n");
      session.field.write(next.text, { anchor: next.anchor, head: next.head });
      session.lastKey = { key: { key: "Enter", shift: true }, event: null };
      commit(session);
      return;
    }
    syncSelection(session);
    if (session.field.text() === session.model.text)
      breakHere(session, sendOps(session, [{ t: "newline", shift: true }], null));
  };
  /** The line break that was `sent` to the page, in the field here. */
  const breakHere = (session: Session, sent: boolean) => {
    const next = replaceSelection(session.field.read(), "\n");
    session.field.write(next.text, { anchor: next.anchor, head: next.head });
    setModel(session, next);
    session.localSel = { anchor: next.anchor, head: next.head };
    session.selKnown = sent;
    if (lab) lab.edits += 1;
    session.native = true;
    holdEcho(session);
  };

  /**
   * The field may have been sent: its text is kept apart until the page shows what it did. `broken`:
   * the text has the line break already that Enter is taken to have made, before the caret. `previous`:
   * what may have sent it before, and the page has not told of.
   */
  const markSent = (
    session: Session,
    by: "enter" | "send" | "control",
    {
      broken = false,
      iseq = options.lastStamped(options.tab()!),
      previous = markOf(session),
    }: { broken?: boolean; iseq?: number; previous?: EnterMark | null } = {},
  ) => {
    dropMark();
    // After a cleared Enter, the field here shows only what was typed since (commit sent it
    // behind the earlier text): this Enter sends all the page holds, as far as is known.
    const cleared = previous?.state === "cleared" ? previous : null;
    const { text, anchor, head } = session.model;
    const shown = cleared?.local ?? text;
    note(`mark ${text.length} here=${session.field.text().length}`);
    const isBlank = text.trim() === "";
    // Nothing is sent of an empty field, but Enter may break its line.
    if ((isBlank && by !== "enter") || session.field.text() !== shown) return;
    const [from, to] = [Math.min(anchor, head) - (broken ? 1 : 0), Math.max(anchor, head)];
    let around: [string, string] = [text.slice(cleared?.sent.length ?? 0, from), text.slice(to)];
    // An Enter the page has not told of does what the one after it does.
    const isUnknown =
      previous?.by === "enter" &&
      by === "enter" &&
      !broken &&
      (cleared !== null || previous.local === text);
    if (isUnknown) {
      const whole = brokenText(previous);
      const moved = movedBy(previous);
      around = [whole.slice(0, from + moved), whole.slice(to + moved)];
    }
    mark = {
      ...{ session, sent: text, localEnd: shown.length, local: shown, around, by },
      state: isBlank || (broken && session.enter === "breaks") ? "broken" : "shown",
      steps: isUnknown ? previous.steps.map((step) => ({ ...step, typed: null })) : [],
      line: isUnknown && previous.line,
      doubtful: isUnknown ? previous.doubtful : !isAcknowledged(session.broke),
    };
    noteStep(mark, iseq);
    scheduleRelease();
  };
  /**
   * The page's field with its line broken where Enter was pressed. In a field that was emptied here one
   * types on in that place; in the text, there (typedAtEnter) or behind all of it.
   */
  const brokenText = (m: EnterMark) => {
    const [head, tail] = m.around;
    const typed = typedAfter(m);
    return `${head}\n${m.state === "cleared" ? typed + tail : tail + typed}`;
  };
  /** The page has told of this input, and its changes for it have come. */
  const isAcknowledged = (iseq: number) => {
    const tab = options.tab()!;
    return iseq <= options.lastStamped(tab) - options.outstanding(tab);
  };
  /** How much further on what follows Enter's place is there than in the model. */
  const movedBy = (m: EnterMark) =>
    m.state === "cleared" ? m.around[0].length + 1 - m.sent.length : 1;
  /** Everything typed until now has been sent, the last of it with this number. */
  const noteStep = (m: EnterMark, iseq = options.lastStamped(options.tab()!)) => {
    // Of lines without text nothing is sent.
    const kept = m.sent.trim() === "" ? m.sent : "";
    m.steps.push({ iseq, broken: brokenText(m), typed: kept + typedAfter(m) });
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
    if (m.state === "cleared") return;
    // Of lines without text, or as a reply is being written that nothing can join, Enter sends nothing.
    if (m.sent.trim() === "" || sendBlockedFor(session.field.element)) return;
    if (m.localEnd === 0) {
      // Already empty here (a second press after a cleared one): only the mark says so.
      m.state = "cleared";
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
    m.state = "cleared";
    // Behind it, wherever Enter was pressed: that is where the page's caret is now, in an empty field or
    // after the break.
    if (typed === "")
      session.model = { ...session.model, anchor: m.sent.length, head: m.sent.length };
    note(`cleared ${m.sent.length} typed=${typed.length}`);
  };

  /**
   * The field here shows Enter's text again: the page kept it (did not send), or is not known to
   * have sent it. From then on it is an ordinary mark.
   */
  const restoreCleared = (session: Session) => {
    const m = mark;
    if (m === null || m.state !== "cleared" || m.session !== session) return;
    const shift = (offset: number) => offset + m.sent.length;
    const caret = { anchor: shift(session.localSel.anchor), head: shift(session.localSel.head) };
    session.field.write(m.sent + m.local, caret);
    session.localSel = caret;
    m.local = m.sent + m.local;
    m.localEnd = m.sent.length;
    m.state = "shown";
    note(`restored ${m.sent.length}`);
  };

  /**
   * An acknowledgement that covers Enter tells what it did, however much was typed since: the page
   * holds what was typed after it by then, and either nothing else, or its line broken in two.
   */
  const settleEnter = ({ iseq, edit }: SettledAck) => {
    const m = mark;
    if (m === null || !edit || edit.hash === "" || edit.node !== nodeId(m.session)) return;
    const at = m.steps.filter((step) => step.iseq <= iseq).length - 1;
    if (at < 0) return;
    m.steps.splice(0, at);
    const { broken, typed } = m.steps[0]!;
    const { field, pageValue } = m.session;
    const seen = field.kind === "value" ? pageValue.startsWith(broken) : m.line && !m.doubtful;
    if (isAll(edit, broken, seen)) brokeLine(m);
    else if (typed !== null && isAll(edit, typed)) {
      if (m.sent.trim() !== "")
        tookText(m, iseq === options.lastStamped(options.tab()!) ? edit.sel : undefined);
      else if (typed.trim() !== "") {
        // Nothing came of it, as there was nothing to send.
        learnEnter(m, "sends");
        dropMark();
      }
    } else if (m.line && m.state === "cleared" && idle()) {
      // It broke the line of a text that the page had made something else of, as a list, or may have
      // broken this one: its copy says.
      if (!m.doubtful) learnEnter(m, "breaks");
      verify(m.session, true);
    }
  };

  /** Enter broke the line: the field shows all of its text, and goes on with it. */
  const brokeLine = (m: EnterMark) => {
    const { session } = m;
    const text = brokenText(m);
    learnEnter(m, "breaks");
    // It shows that already. An edit of it that waited is one like any other now.
    if (session.model.text === text && !(m.state === "deferred" && session.composing))
      return release(session);
    const [head, tail] = m.around;
    lookAtCaret(session);
    if (m.localEnd === 0 && session.field.surround) {
      if (!session.composing && session.field.text() !== m.local)
        session.field.write(m.local, session.localSel);
      // Nothing is written into text that an IME composes, only around it.
      session.field.surround(`${head}\n`, tail);
    } else {
      // Otherwise what the page has shows once all that was typed is there.
      const { anchor, head: caret } = session.localSel;
      const isApart = m.state === "deferred" || Math.min(anchor, caret) < m.localEnd;
      if (session.composing || isApart) return;
    }
    dropMark();
    const moved = m.state === "cleared" ? head.length + 1 : 1;
    session.localSel = moveSel(session.localSel, moved);
    if (session.before !== null)
      session.before = {
        text: `${head}\n${session.before.text}${tail}`,
        ...moveSel(session.before, moved),
      };
    setModel(session, { text, ...moveSel(session.model, movedBy(m)) });
    if (!session.composing) session.field.write(text, session.localSel);
    session.composed = session.native = session.unheard = true;
    note(`broke the line ${text.length}`);
  };

  /**
   * The page sent the text and holds what was typed after it. Where that was cleared here, the field
   * shows it already, and only the model follows (safe mid-composition). `sel`: the page's selection,
   * where that is known.
   */
  const tookText = (m: EnterMark, sel: EditState["sel"] | undefined) => {
    const { session } = m;
    const typed = typedAfter(m);
    learnEnter(m, "sends");
    if (m.state !== "cleared") {
      if (session.composing || session !== current) return;
      lookAtCaret(session);
      session.localSel = moveSel(session.localSel, -m.localEnd);
      session.field.write(typed, session.localSel);
    }
    dropMark();
    const caret = sel ? { anchor: sel[0], head: sel[1] } : moveSel(session.model, -m.sent.length);
    setModel(session, { text: typed, ...caret });
    if (sel) session.selKnown = true;
    note(`sent and cleared ${typed.length}`);
  };

  /**
   * The field being edited goes on in `element`, which stands in its place and may lack what was
   * typed last: the page has that, or will have it, at the caret the model says.
   */
  const goOnIn = (old: Session, element: HTMLElement): Session | null => {
    const field = fieldFor(element);
    if (field === null) return null;
    const session: Session = {
      ...old,
      field,
      before: null,
      composing: false,
      composed: false,
      dirty: false,
      native: true,
      lastKey: null,
      arrowing: false,
      // As it is now: it shows if nothing more comes of what was typed.
      pageValue: field.text(),
      unheard: false,
    };
    // A carried field goes on waiting for the page's text.
    if (!old.pending) field.write(localText(old), old.localSel);
    if (mark?.session === old) mark.session = session;
    if (personIn === old.field.element) personIn = element;
    sessions.set(element, session);
    current = session;
    scheduleSync();
    return session;
  };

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
    // Typed only where the page has its focus still: it may have taken focus away by itself.
    if (remoteFocusId === nodeId(session)) settleWaiting(session);
    else dropWaiting(session);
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
    personActs(session.field.element);
    takeArrow(session);
    if (session.composing || isImePlaceholderKey(event)) {
      session.lastKey = null;
      // Safari names an IME's Enter, which it sends once the composition has ended.
      unnamedKey =
        event.key === "Enter" ? null : { composed: session.composing || event.isComposing };
      return;
    }
    unnamedKey = null;
    if (!MODIFIER_KEYS.has(event.key) && !/^[yz]$/i.test(event.key)) undoing = null;
    const altGraph = event.getModifierState?.("AltGraph") === true;
    const shortcut = (event.ctrlKey || event.metaKey) && !altGraph;
    if (
      MENU_KEYS.has(event.key) &&
      !shortcut &&
      !event.altKey &&
      menuOpenFor(session.field.element)
    ) {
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
      if (!shortcut && !event.altKey && !session.field.singleLine)
        if (event.shiftKey || breaksHere(session)) {
          // A line break, made here natively and sent as the key.
          session.lastKey = { key: { key: "Enter", shift: event.shiftKey }, event };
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
    if (/^Arrow(Up|Down)$/.test(event.key) && !shortcut && !event.shiftKey && !event.altKey) {
      sendArrow(session, event);
      return;
    }
    if (shortcut && !event.altKey && /^[yz]$/i.test(event.key) && pageUndoes(session)) {
      event.preventDefault();
      undo(session, event.shiftKey || event.key.toLowerCase() === "y");
      return;
    }
    if (
      event.key === "Backspace" ||
      event.key === "Delete" ||
      CARET_KEYS.has(event.key) ||
      MODIFIER_KEYS.has(event.key) ||
      isPasteShortcut(event) ||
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
    // It changed nothing, as a Backspace at the start: no input event ended the edit it began.
    if (current !== null && current.before !== null && !current.composing) commit(current);
    if (current !== null) takeArrow(current);
    if (event.key === "Enter" && !event.isComposing && unnamedKey !== null) {
      const { composed } = unnamedKey;
      unnamedKey = null;
      const session = composed || !active() ? null : sessionAt(event.target);
      if (session?.field.singleLine === true) sendEnter(session, eventMods(event), null);
      return;
    }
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
    personActs(session.field.element);
    takeArrow(session);
    session.arrowed = false;
    const type = event.inputType;
    const composing = event.isComposing || session.composing;
    if (/^history/.test(type) && (composing || pageUndoes(session))) {
      // From a menu or a gesture, without a key; or past an IME, whose letters the page has not got
      // yet: the composition goes on, as the browser would leave its caret in the wrong place.
      event.preventDefault();
      if (!composing) undo(session, type === "historyRedo");
      return;
    }
    undoing = null;
    session.field.password?.editing();
    if (
      (type === "insertParagraph" || type === "insertLineBreak") &&
      !event.isComposing &&
      !session.composing
    ) {
      // A soft keyboard's Return comes without a key event.
      if (session.lastKey?.key.key !== "Enter" && breaksHere(session))
        session.lastKey = { key: { key: "Enter", shift: false }, event: null };
      // Of the key just pressed: only one that types a line break is kept.
      if (session.lastKey?.key.key === "Enter") {
        captureBefore(session);
        holdTyping(session);
        return;
      }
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
    session.field.password?.edited();
    session.dirty = true;
    holdTyping(session, edit.inputType);
    if (edit.isComposing) {
      session.composing = session.composed = true;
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
    personActs(session.field.element);
    if (unnamedKey !== null) unnamedKey.composed = true;
    takeArrow(session);
    session.arrowed = session.pending = false;
    captureBefore(session);
    session.composing = session.composed = true;
    session.dirty = true;
    session.lastKey = null;
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    if (!active()) return;
    if (unnamedKey !== null) unnamedKey.composed = true;
    const session = sessionAt(event.target);
    if (session === null || !session.composing) return;
    session.composing = false;
    commit(session);
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    personActs(session.field.element);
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
    if (
      mark?.by === "control" &&
      (event.type === "mousedown" || event.type === "touchstart") &&
      !(isElement(event.target) && event.target.closest(SEND_CONTROLS))
    )
      mark.by = "past";
    undoing = null;
    const pressed = hybridFieldElement(event.target);
    if (pressed !== null) personActs(pressed);
    if (session === null) return;
    if (inField(session, event.target)) {
      sentFrom = null;
      // A press that reaches the page puts its caret under the pointer, not where it is here.
      if (event.type === "mousedown" && !localPressAt(event.target)) session.selKnown = false;
    }
  };
  const onPressElsewhere = (event: Event) => {
    if (event.isTrusted && isElement(event.target)) pressedElsewhere(event.target);
  };
  /** A press on a button elsewhere (a send button) may send the field, as Enter does. */
  const pressedElsewhere = (target: Element) => {
    if (!active() || current === null || inField(current, target)) return;
    if (target.closest(SEND_CONTROLS) === null) return;
    const session = current;
    // What the person typed before the press is part of what it sends.
    commit(session, true);
    settleWaiting(session);
    if (session.composing) return;
    // Only a control that says it sends empties the field here; any other press may send it.
    const sends = pressSends(target);
    // After a cleared Enter, another control is not taken to send: the cleared mark stays.
    if (!sends && markOf(session)?.state === "cleared") return;
    markSent(session, sends ? "send" : "control");
    if (sends) clearSent(session);
  };
  const onTap = (event: TouchEvent) => {
    if (!event.isTrusted || !active() || current === null) return;
    if (inField(current, event.target) && !localPressAt(event.target)) current.selKnown = false;
  };
  const onSelectionChange = () => {
    const session = current;
    if (!active() || session === null || session.composing) return;
    takeArrow(session);
    lookAtCaret(session);
    if (session.field.text() !== session.model.text) return;
    if (session.selKnown && sameSel(session.localSel, session.model)) return;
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
      const listeners: Array<[string, (event: never) => void]> = [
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
      for (const [type, listener] of listeners)
        doc.addEventListener(type, listener as EventListener, true);
      doc.addEventListener("selectionchange", onSelectionChange);
      // Gone on with in a rebuilt page (restoreHook), whose own changes are held back as before.
      if (current?.field.element.ownerDocument === doc && !current.pending) holdEcho(current);
      return () => {
        for (const [type, listener] of listeners)
          doc.removeEventListener(type, listener as EventListener, true);
        doc.removeEventListener("selectionchange", onSelectionChange);
        // A finger still down there never comes up here.
        touching = false;
        if (current !== null && current.field.element.ownerDocument === doc) current = null;
      };
    },
    localPress: localPressAt,
    pressed(target) {
      pressedElsewhere(target);
      const tab = options.tab();
      if (!active() || current === null || tab === null || !pressSends(target)) return false;
      sentFrom = { session: current, after: options.lastStamped(tab) };
      return true;
    },
    remoteFocus(focus) {
      remoteFocusId = focus === null || !focus.editable ? null : focus.id;
    },
    pageMutation(ids, lines = []) {
      const session = watched();
      if (!active()) return;
      const m = mark;
      if (m !== null && lines.some((id) => isWithin(m.session.field.element, id))) m.line = true;
      if (session === null || session.field.kind !== "editable") {
        note(`page mutation: no session`);
        return;
      }
      if (!ids.some((id) => isWithin(session.field.element, id))) return;
      if (mutationTimer !== null) {
        mutationAgain = true;
        return;
      }
      let tries = 0;
      const check = () => {
        mutationTimer = null;
        if (watched() !== session) return;
        // Asked for once every input is acknowledged and the person is not mid-edit.
        if (!idle()) {
          if (++tries < 20) mutationTimer = setTimer(check, MUTATION_CHECK_MS);
          else note(`page mutation: never idle`);
          return;
        }
        const asked = verify(session);
        note(`page mutation: reconcile ${asked}`);
        if (mutationAgain) {
          mutationAgain = false;
          tries = 0;
          mutationTimer = setTimer(check, MUTATION_CHECK_MS);
        }
      };
      mutationTimer = setTimer(check, MUTATION_CHECK_MS);
    },
    pageValue(id, text) {
      if (!active() || id < 0) return false;
      const editing = current !== null && nodeId(current) === id;
      const session = editing ? current : sessions.get(options.nodeFor?.(id) as Element);
      if (!session || session.field.kind !== "value") return false;
      session.pageValue = text;
      session.unheard = false;
      if (editing) scheduleSync();
      return editing;
    },
    settled(ack) {
      if (!active()) return;
      if (ack.final && !ack.fenced) dispatchUntil = now() + DISPATCH_WAIT_MS;
      if (ack.mode === "page") lastAck = ack;
      const tab = options.tab();
      if (ack.mode === "page") settleEnter(ack);
      if (sentFrom && ack.iseq > sentFrom.after && ack.edit?.node === nodeId(sentFrom.session))
        sentFrom = null;
      settleLeft();
      const session = current;
      if (session === null) return;
      if (tab === null || options.outstanding(tab) > 0) return;
      syncPage();
      session.undone = false;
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
        markOf(session)?.state !== "cleared" &&
        (editHash(session.field.text()) !== edit.hash || session.native)
      ) {
        // The same text, edited here natively, is in nodes of this browser's making: the page's
        // own nodes are taken, so that its later changes (a clear after sending) apply here.
        const asked = options.reconcile?.() === true;
        note(`reconcile ${asked}`);
      }
    },
    playing() {
      const session = watched();
      if (session?.field.kind !== "editable") return () => {};
      const { element } = session.field;
      const at = element.ownerDocument.getSelection?.()?.anchorNode;
      const wasIn = at != null && element.contains(at);
      return () => {
        session.field.tidy?.();
        if (session !== current || !wasIn || at.isConnected) return;
        if (session.field.text() !== localText(session)) return;
        session.field.write(localText(session), session.localSel);
        session.composed = true;
      };
    },
    replayApplied() {
      if (!active() || current === null || current.field.kind !== "editable") return;
      settlePending(current);
      syncPage();
    },
    patched() {
      if (!active()) return;
      const session = watched();
      note(`patched ${session?.field.text().length ?? -1}`);
      if (session !== null && session.field.kind === "editable") rememberIds(session);
      if (
        session !== null &&
        mark !== null &&
        mark.state === "cleared" &&
        mark.session === session
      ) {
        // The page's copy is here now: it decides whether Enter's text was sent.
        const shown = session.field.text();
        const m = mark;
        if (shown === m.local) {
          learnEnter(m, "sends");
          dropMark();
          setModel(session, {
            text: shown,
            anchor: Math.min(shown.length, session.localSel.anchor),
            head: Math.min(shown.length, session.localSel.head),
          });
          session.selKnown = false;
          note(`patched: sent and cleared ${shown.length}`);
        } else if (shown === m.sent + m.local) {
          // Kept: it is shown again, an ordinary mark from here.
          const shift = (offset: number) => offset + m.sent.length;
          session.localSel = {
            anchor: shift(session.localSel.anchor),
            head: shift(session.localSel.head),
          };
          m.local = shown;
          m.localEnd = m.sent.length;
          m.state = "shown";
          note(`patched: kept ${m.sent.length}`);
        }
      }
      // Empty lines at its end show in it, too.
      const m = mark;
      if (m?.session === session && (m.state === "broken" || m.state === "shown") && idle())
        if (session.field.text() === brokenText(m)) brokeLine(m);
      const check = releaseCheck;
      releaseCheck = false;
      if (
        check &&
        session !== null &&
        mark !== null &&
        mark.session === session &&
        mark.state === "deferred" &&
        session.field.text() === session.model.text
      ) {
        // The page still holds the sent text: the edits of it that waited are shown and sent.
        session.native = false;
        session.field.write(mark.local, session.localSel);
        release(session);
        return;
      }
      if (session !== null && session.field.kind === "editable") {
        session.native = session.picked = false;
        // The patch puts the caret back by its distance from the end: the person's goes back.
        if (
          session === current &&
          !session.composing &&
          session.field.text() === localText(session)
        )
          session.field.write(session.field.text(), session.localSel);
      }
      syncPage(true);
    },
    idle,
    composing: () =>
      current !== null && current.composing && current.field.text() !== localText(current),
    flush() {
      if (!active() || current === null) return;
      commit(current, true);
      settleWaiting(current);
    },
    carry(target, text) {
      const session = active() ? sessionAt(target) : null;
      if (session === null || session.composing) return;
      // Nothing typed since, every input acknowledged: the replay shows the page's field already.
      if (text === "" && idle()) return;
      pageHolds(session, text);
      note(`carried ${text.length}`);
    },
    handOver(gone, target) {
      if (!active()) return false;
      const from = sessions.get(gone);
      if (from === undefined) return false;
      sessions.delete(gone);
      if (!from.pending) {
        const tab = options.tab();
        if (markOf(from) !== null || tab === null || options.outstanding(tab) === 0) return false;
        const session = goOnIn(from, target as HTMLElement);
        if (session !== null) holdEcho(session);
        note(`went on ${from.model.text.length}`);
        return session !== null;
      }
      const session = sessionAt(target);
      if (session === null || session.composing) return false;
      const text = from.model.text.slice(from.pendingFrom);
      pageHolds(session, text);
      note(`handed over ${text.length}`);
      return true;
    },
    restoreHook: {
      capture() {
        if (!active() || current === null) return null;
        // As it stands: what the page changed is taken in, and the caret is where it is now.
        adoptDrift(current);
        const { text, anchor, head } = current.field.read();
        if (text === localText(current)) current.localSel = { anchor, head };
        return { session: current, id: nodeId(current) };
      },
      restore(_iframe, { session: old, id }, context) {
        const element = context?.getNode?.(id) as HTMLElement | null | undefined;
        if (!element || !sameField(old.field.element, element)) return;
        const tab = options.tab();
        if (tab === null) return;
        // An editing host shows all the page has once nothing is on its way there: begun anew.
        if (old.field.kind === "editable" && options.outstanding(tab) === 0) return;
        goOnIn(old, element);
        note(`rebuilt ${old.model.text.length}`);
      },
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
      if (mutationTimer !== null) clearTimer(mutationTimer);
      dropMark();
      current = null;
    },
  };
}
