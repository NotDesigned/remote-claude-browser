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
 * did in it the last time (Session.enter), all else that it may have done is kept beside that
 * (guesses.ts), and the first acknowledgement after Enter puts the field right (settleEnter), however
 * much was typed since and is still on its way. At the first Enter in a site's fields nothing is known:
 * the text stays as it is until that acknowledgement, with a line more once one types on or presses Enter
 * again.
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
import { typesText } from "./focus-follow";
import { isElement } from "./pointer";
import type { SettledAck } from "./input-seq";
import { sameField, type RebuildRestoreHook } from "../rebuild-restore";
import { menuOpenFor, pressSends, SEND_CONTROLS, sendBlockedFor } from "./page-controls";
import { branch, clearedLate, sure, take, told, type Did, type Guess } from "./guesses";
import { domField, type HybridField } from "./hybrid-field";
import {
  brokenLines,
  commonEnds,
  fromNearerEnd,
  holds,
  inBlock,
  mapOffset,
  mapSel,
  MODIFIER_KEYS,
  planHybridEdit,
  playInput,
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
/** A line break waits so long for the layout that the page is known to give its field with it. */
export const LAYOUT_MS = 400;
const FRAME_MS = 16;
/**
 * A page that says at an Enter that it has the text still, and sends it, has cleared its field so long
 * after that answer. The Enter itself may have been long on its way.
 */
export const KEPT_MS = 800;
/** A field that is in another place this long after a line break is there for that. */
const LAYOUT_CHANGE_MS = 2_000;
/** A click this soon after a tap is that tap. */
const CLICK_AFTER_TAP_MS = 1_000;
/** What a keyboard makes of a word that a press cut off comes with that press, or this soon after it. */
export const LATE_WORD_MS = 400;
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
  /** And which those are, oldest first. */
  onItsWay(tab: TabId): readonly InputUp[];
  /** The page has not acknowledged a press: where it has its focus after that is not known. */
  pressOutstanding?(tab: TabId): boolean;
  getNodeId(node: Node): number;
  /** The replay node of a recorder id. */
  nodeFor?(id: number): Node | null;
  /** The site of the page in view, for what is learned of its fields. */
  site?(): string;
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
  /**
   * Lines were written into an editing host here, and the caret is there now: a browser keeps it in
   * sight only where the person types.
   */
  broke?(field: HybridField, offset: number): void;
  /**
   * Asks for the page's copy of the focused editing host (the mirror's editable patch); at once where the
   * page has another text there (`isOther`).
   */
  reconcile?(nodeId?: number, isOther?: boolean): boolean;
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
   * this browser made).
   */
  pageMutation(ids: readonly number[]): void;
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
  /**
   * The nodes under the caret are about to go, in this editing host (a recorder id). It is where the
   * browser has it by now, which may not have told of a move yet (selectionchange). Whether the page has
   * its focus there, once it has all the presses here.
   */
  look(nodeId: number): boolean;
  /** The focused editing host was patched from the page's copy. */
  patched(): void;
  /** Nothing sent is unacknowledged and the person is not in the middle of an edit. */
  idle(): boolean;
  /** And the page has done with all of it: its copy of the editor has it. */
  takesCopy(): boolean;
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
   * Never sent. It shows at once, and the page's own changes there are held back until its copy comes. Once
   * all input is acknowledged, its field is here as it is, and nothing is carried.
   */
  carry(target: Element, text: string): void;
  /**
   * The page put `target` in place of `gone`. Where it did so for what was sent from there, `target` holds
   * what was typed since (carry), but for what the page took before it had that field. Where nothing was
   * sent, or a line was broken, the person goes on in `target` with their text and caret, as what they typed
   * last is still on its way to it. False when neither is so.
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

/** `breaks late`: the page's first word on an Enter was that nothing came of it. */
type EnterDoes = "breaks" | "breaks late" | "sends";

interface Session {
  field: HybridField;
  model: FieldState;
  /** The page's selection is the model's. */
  selKnown: boolean;
  /** The field before the edit under way. */
  before: FieldState | null;
  composing: boolean;
  /** The word that an IME is composing, or composed last. */
  word: string;
  /**
   * When it was sent for a press, which ends that composition. What the keyboard makes of the word then (iOS
   * corrects it) is no text typed since, also where the focus has gone and come back by itself.
   */
  cutAt: number;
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
  /** The page wrote its text anew, for an undo or a pick from its menu: its copy has not come since. */
  rewritten: boolean;
  /**
   * What the last Enter did that the page has told of: the next is taken to do the same. Until one has,
   * a text area is taken to break its line, as it does by itself, and an editing host to send.
   */
  enter: EnterDoes | undefined;
  /** Up or Down was the last key: the page may have a menu open that says nothing of itself. */
  arrowed: boolean;
  /** And what it did to the caret here has not been looked at. */
  arrowing: boolean;
  /** It moved that: likely the page's as well, unless a menu there took the key. */
  arrowMoved: boolean;
}

/**
 * Enter, or a press on a button, may have sent the field: until the page shows what it did, all that it
 * may have done is kept (`guesses`), and the field here shows one of them. What is typed since is sent
 * as usual, planned against the one shown. An edit of the sent text itself waits: if the page cleared
 * the field, it edits a message that is gone and is dropped, else it is sent once the page is known to
 * have kept the text (it broke a line, or RELEASE_MS passed; in a single-line field, a form's, once it
 * acknowledged Enter), or before what the person does next (settleWaiting).
 */
interface EnterMark {
  session: Session;
  /**
   * What may have sent it: Enter, a control that says it sends, or another control, which may have
   * opened a menu as well. When the person has pressed something since that sends nothing (`past`) and
   * the page still holds the text, that one did not send, and what the page does later is its own doing.
   * Shift+Enter is known to break the line (`break`), which only shows later.
   */
  by: "enter" | "send" | "control" | "past" | "break";
  /** The number of the Enter, or of the last input before the press. */
  iseq: number;
  guesses: Guess[];
  /**
   * The one that the field here shows, whose page is the model. An editing host is emptied at once where
   * Enter is taken to have sent its text (`sent`): the person typing on, often straight into a
   * composition, does so in the field as the page will show it. Waiting for the page's clear instead
   * leaves the sent text here, the next message typed after it, until the person pauses: a composition
   * cannot be written under, and a continuous IME is composing nearly all the time.
   */
  shown: Guess;
  /** Nothing is known of what Enter does in the site's fields. */
  isNew?: boolean;
  /** The page has said that nothing came of it yet. */
  isKept?: true;
  /** The one to show once an IME is done with the word that it composes, or the page has answered. */
  late?: Guess | undefined;
  /** Enter is known to break the line here, or had nothing to send: any edit goes at once. */
  loose: boolean;
  /** When that was, and since when nothing sent before it, for it or after it is unanswered. */
  at: number;
  answeredAt?: number | undefined;
  /** The field here at the last edit: other than the model where an edit of the sent text waits. */
  local: string;
  /** What was typed since lies there, so long; in the model it begins at `shown.from`. */
  here: number;
  typed: number;
}
/** Where a field is on its page, and what it is known by there while it is as high as that. */
interface Place {
  id: string;
  left: number;
  width: number;
  top: number;
  bottom: number;
}
const isWaiting = (m: EnterMark) => m.local !== m.shown.page.text;
/** What was typed after the text that Enter may have sent. */
const typedSince = (m: EnterMark) => m.local.slice(m.here, m.here + m.typed);

/** Keys a page menu attached to the field takes while it is open. */
const MENU_KEYS = new Set(["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"]);
const NATIVE_SHORTCUTS = new Set(["a", "c", "insert", "x", "y", "z"]);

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

/** A field with this text, and its caret after it. */
const atEnd = (text: string): FieldState => ({ text, anchor: text.length, head: text.length });

const sameSel = (a: Sel, b: Sel) => a.anchor === b.anchor && a.head === b.head;
const eachEnd = ({ anchor, head }: Sel, to: (offset: number) => number): Sel => ({
  anchor: to(anchor),
  head: to(head),
});
const breaksIn = (text: string) => text.split("\n").length - 1;
/** What a keyboard may make of a word: that, ended or corrected, or the characters that it stands for. */
const isMadeOf = (word: string, data: string) =>
  data === word ||
  (data.length > 1 && data[0]!.toLowerCase() === word[0]?.toLowerCase()) ||
  (/^\p{Script=Han}/u.test(data) && !/^\p{Script=Han}/u.test(word));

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
  let touchedAt = Number.NEGATIVE_INFINITY;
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
  /** The field that had the focus as its nodes were about to go (look). */
  let looked: Session | null = null;
  /** The field in which the person last did an undo or a redo: until they do more, its caret is the page's. */
  let undoing: Session | null = null;
  /**
   * One types in a field here that the page may not have focused: a button that sends was pressed, and has
   * the focus there, which would take the keys, and a space or an Enter would press it again. Text goes in
   * where the page's selection is all the same, which is still in its field, and brings the focus back.
   * `text`: the number of the first since. Nothing but that goes before it, as any key may move the
   * selection out of the field, and no key for a letter; until the page has told that its focus is there,
   * with that text, or with the press where nothing is typed. After a tap, and in a field that has come in
   * place of the one that sent, the focus goes (`goes`) where the page has its own in no field by then: a
   * phone's keyboard closes with it, and what was typed since is nowhere.
   */
  let away: { session: Session; text: number | null; goes: boolean } | null = null;
  /** The editor that has come for the next message, until the page has told that it has what is here. */
  let coming: Session | null = null;
  /** What Enter did last in the editors, and the text areas, of a site: a page mounts new ones. */
  const learned = new Map<string, EnterDoes>();
  /**
   * Where a site has its fields when a line break has it put them elsewhere, or make them wider: a
   * composer of one row gets another layout with its second line. A break shown before that is a jump more.
   */
  const leaves = new Set<string>();
  /** And where they stay as they are. */
  const stays = new Set<string>();
  /** The last line break that such a layout may come of, and where the field was. */
  let asked: (Place & { at: number; breaks: number; isTouched?: true }) | null = null;
  let layoutTimer: unknown = null;
  /** Where the field was after the last edit of it, and the field whose text is held in one row. */
  let row: Place | null = null;
  let held: { session: Session; timer: unknown } | null = null;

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
  /**
   * They type on, in what the page will have. Where that has said that it has the text still (`isKept`), a
   * caret in the text, or a key that is for it (`isEdit`), can only mean the text that is there. True where
   * the field here was written for that.
   */
  const typesOn = (session: Session, isEdit = false): boolean => {
    personActs(session.field.element);
    const m = markOf(session);
    if (m?.isKept && m.late?.did === "sent" && !session.composing) {
      const { anchor, head } = session.field.read();
      if (isEdit || Math.min(anchor, head) < m.local.length) keepsText(m);
    } else if (m?.isNew && !m.isKept && m.shown.did === "kept" && !session.composing) {
      // A line broken, as a sent text in sight for a round trip more is less than one lost. But where the page
      // has cleared the field, that is known, though its answer to the Enter comes behind it.
      const goes = session.field.text() === "" ? "sent" : "broke";
      const guess = m.guesses.find(({ did }) => did === goes);
      if (guess) m.late = guess;
    }
    return showLate(session);
  };
  /** What Enter was taken to have sent is the person's to edit again, at once. */
  const keepsText = (m: EnterMark) => {
    delete m.late;
    m.loose = true;
  };
  /** Or press something, and find the line broken that is known to be; nothing else goes for that. */
  const showBreak = (session: Session) => {
    if (markOf(session)?.late?.did === "broke") showLate(session);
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
      if (from < m.here || from > m.here + m.typed) return;
      if (
        from === m.here &&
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
  /** How long the page may take still to clear its field, if it sent the text. */
  const mayClearIn = (m: EnterMark) => KEPT_MS - (now() - (m.answeredAt ?? now()));
  /** It has had the time for that, and shows the text still. */
  const isKeptLong = (m: EnterMark) => m.shown.did === "kept" && mayClearIn(m) <= 0;
  /** The same, where the text that may be sent is kept apart from what is typed. */
  const apartIn = (session: Session): EnterMark | null => {
    const m = markOf(session);
    return m?.loose ? null : m;
  };
  /** The field was emptied here, and the page may have its text still. */
  const isEmptied = (session: Session) => markOf(session)?.shown.did === "sent";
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
    const from = away?.session === session ? away : null;
    for (const planned of ops) {
      const iseq = options.lastStamped(tab) + 1;
      const isFirst = from !== null && from.text === null;
      // An Enter would press the button.
      const op: HybridOp =
        isFirst && planned.t === "newline" ? { t: "insert", text: "\n" } : planned;
      if (isFirst && (op.t === "key" || op.t === "selectAll")) continue;
      if (isFirst) from.text = iseq;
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
        send(keyMessage(tab, "up", "Enter", "Enter", mods));
        if (lab && !op.shift) lab.enters += 1;
      } else if (op.t === "char" && keyEvent !== null && from === null) {
        const mods = eventMods(keyEvent);
        send(keyMessage(tab, "down", keyEvent.key, keyEvent.code, mods, op.text));
        send(keyMessage(tab, "up", keyEvent.key, keyEvent.code, mods));
      } else {
        send({ t: "text", tab, insert: op.text });
        if (lab) lab.inserts += 1;
      }
      const m = markOf(session);
      // The browser here has made the break that Enter makes there.
      if (op.t === "newline" && !op.shift) entered(session, "enter", "broke", iseq);
      else if (m !== null)
        for (const guess of new Set([m.shown, ...m.guesses])) take(guess, op, iseq);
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
    const m = markOf(session);
    // Without an edit that waits, the field here has what the page has.
    if (m !== null && !isWaiting(m)) m.local = next.text;
    if (m !== null) m.shown.page = next;
    if (session.field.kind !== "editable" || model.text === next.text) return;
    if (texts.push(model.text) > TEXTS_KEPT) texts.shift();
  };

  const begin = (element: HTMLElement, typed?: InputEvent): Session | null => {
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
        word: "",
        cutAt: Number.NEGATIVE_INFINITY,
        composed: false,
        dirty: false,
        native: false,
        lastKey: null,
        pageValue: read.text,
        unheard: false,
        texts: [],
        undone: false,
        localSel: { anchor: read.anchor, head: read.head },
        rewritten: false,
        enter: learned.get(learnedAs(field)),
        arrowed: false,
        arrowing: false,
        arrowMoved: false,
      };
      sessions.set(element, session);
    } else if (typed && isOfCutWord(session, typed)) {
      session.field.write(localText(session), session.localSel);
      session.cutAt = Number.NEGATIVE_INFINITY;
    } else if (typed) {
      // What the field has more than before is the person's.
      const { kind } = session.field;
      const { pageValue: text } = session;
      // Behind what was typed, it is not what the page's has by now.
      const isLate = markOf(session) !== null || options.outstanding(options.tab() ?? "") > 0;
      if (kind === "value" && !isLate && text !== session.model.text)
        setModel(session, { text, anchor: text.length, head: text.length });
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
  const sessionAt = (target: EventTarget | null, typed?: InputEvent): Session | null => {
    const element = hybridFieldElement(target);
    if (element === null) return null;
    if (current?.field.element === element) return current;
    const session = begin(element, typed);
    const focused = element.ownerDocument.activeElement;
    // A keyboard's text goes into the field that has the selection, also after a press on a button.
    if (session !== null && !inField(session, focused)) away = { session, text: null, goes: false };
    return session;
  };

  const rememberIds = (session: Session) => {
    hostIds = new Set(collectSubtreeNodeIds(session.field.element, options.getNodeId));
  };

  /** The person is in the middle of an edit: their text has not all been planned. */
  const personDirty = (session: Session) => session.composing || session.before !== null;
  /** The field's text here as the person last left it (the model's, but for edits that wait). */
  const localText = (session: Session) => markOf(session)?.local ?? session.model.text;
  const learnedAs = (field: HybridField) => `${field.kind} ${options.site?.() ?? ""}`;

  const idle = () => {
    const tab = options.tab();
    if (tab === null) return true;
    if (options.outstanding(tab) > 0) return false;
    return current === null || !personDirty(current);
  };

  /** The page's field holds this, or will: typed into it as the keys came. */
  const pageHolds = (session: Session, page: FieldState) => {
    const { text, ...end } = page;
    setModel(session, page);
    session.localSel = end;
    session.selKnown = true;
    session.dirty = false;
    session.before = null;
    session.unheard = true;
    session.field.write(text, end);
    // Its own nodes for that, some of which can be here already, come with its copy.
    session.native = true;
    holdEcho(session);
  };

  /** Of a message that is sent the page takes out what it knows of, and leaves what was typed here since. */
  const isLeft = (session: Session, text: string) =>
    session.native &&
    !session.composing &&
    markOf(session)?.guesses.some(({ did }) => did === "sent") === true &&
    text !== "" &&
    text !== localText(session) &&
    localText(session).includes(text);

  /** The page empties what was emptied here, and puts a line of its own beside the one that is there. */
  const isLineMore = (session: Session, text: string) =>
    isEmptied(session) &&
    !session.composing &&
    text !== localText(session) &&
    text.replaceAll("\n", "") === localText(session).replaceAll("\n", "");

  /**
   * In an editing host that was emptied here, or whose text the page writes anew (`rewritten`), the
   * page's changes find other nodes than they were made in. What they leave may be no one's text, half
   * of it there twice: it goes, and the page's word or its copy says what the field holds.
   */
  const dropMixed = (session: Session, text: string): boolean => {
    if (session.field.kind !== "editable") return false;
    const edit = pageFocus();
    const told = edit?.node === nodeId(session) && edit.hash !== "" ? edit.hash : null;
    if (told === editHash(text)) return false;
    const isNoText = isEmptied(session) || (session.rewritten && told !== null);
    if (!isNoText && !isLeft(session, text)) return false;
    session.field.write(localText(session), session.localSel);
    return true;
  };

  const hasDrifted = (session: Session) => session.field.text() !== localText(session);
  /**
   * The field holds other text than the model while the person is not editing: the page's change,
   * applied by the replay. Taken as the page's before the person's next edit is planned.
   */
  const adoptDrift = (session: Session) => {
    if (session.composing || !hasDrifted(session)) return;
    const text = session.field.text();
    if (dropMixed(session, text)) return;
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
    const by = local.head - session.model.head;
    session.arrowMoved ||= by !== 0;
    for (const guess of markOf(session)?.guesses ?? []) {
      const caret = Math.max(0, Math.min(guess.page.text.length, guess.page.head + by));
      guess.page = { ...guess.page, anchor: caret, head: caret };
    }
    setModel(session, local);
    session.localSel = { anchor: local.anchor, head: local.head };
    session.composed = true;
  };

  const captureBefore = (session: Session) => {
    if (session.before !== null) return;
    adoptDrift(session);
    session.before = session.field.read();
    // Where a first edit of it finds the field; one of more lines is in no row.
    if (row === null && session.field.kind === "editable" && !session.before.text.includes("\n"))
      row = placeOf(session);
  };

  /** Moves the page's selection to `to`, from the model's (`place`); true when that took a press. */
  const walk = (session: Session, to: Sel, place?: CaretPlace) => {
    const { text, head } = session.model;
    const from = session.selKnown ? session.model : null;
    const ops = walkOps(text, from, to, markOf(session) !== null);
    const sent = sendOps(session, ops, null, { walk: true, place });
    setModel(session, { ...session.model, anchor: to.anchor, head: to.head });
    session.selKnown = sent;
    if (ops.length === 0) return false;
    if (lab) lab.walks += 1;
    const start = walkStart(ops, text, head);
    if (start !== null) options.passed?.(session.field, start);
    return true;
  };

  /** Plans and sends the person's edit of the field since the model. */
  const commit = (session: Session, flush = false) => {
    if (session.composing && !flush) return;
    if (session.composing) session.cutAt = now();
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
    let from: Sel = before ?? session.model;
    let target: FieldState = next;
    if (marked !== null) {
      // The page is told only what was typed since the sent text; an edit of that waits.
      const planned = forPage(marked, before, next, lastKey?.key ?? null);
      if (before !== null) from = planned.from;
      target = planned.target;
      // An editor's copy tells whether the page has the text still, once it had the time to clear it.
      if (target !== next)
        scheduleRelease(
          session.field.kind === "editable"
            ? Math.max(SELECTION_SETTLE_MS, mayClearIn(marked))
            : RELEASE_MS,
        );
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
      marked !== null,
    );
    const sent = sendOps(session, ops, lastKey?.event ?? null, { place });
    setModel(session, target);
    session.selKnown = sent;
    session.native = true;
    session.unheard = true;
    edited.add(session);
    if (lab) lab.edits += 1;
    holdEcho(session);
  };

  /**
   * What of an edit of the field here, from `before` to `next`, goes to the page while it is not known
   * whether that has sent the text: the model as the edit leaves it, and where in the model it began.
   */
  const forPage = (
    m: EnterMark,
    before: FieldState | null,
    next: FieldState,
    key: LastKey | null,
  ): { from: Sel; target: FieldState } => {
    const { text } = m.shown.page;
    const waited = isWaiting(m);
    // As far as the caret: a letter typed before one like it is not taken for typed after that one.
    const caret = before === null ? Infinity : Math.min(before.anchor, before.head);
    const { prefix, suffix } = commonEnds(m.local, next.text, Math.min(caret, next.head));
    const [end, grown] = [m.local.length - suffix, next.text.length - m.local.length];
    let [start, length] = [m.here, m.typed];
    // Nothing typed yet: wherever the person types first is where it begins.
    if (length === 0 && !waited && prefix === end && prefix === caret)
      start = m.shown.from = prefix;
    const [was, long] = [start, length];
    const isInside = prefix >= start && end <= start + length;
    // A key pressed over a selection that ends where one types is no edit of the text before it, as what a
    // keyboard puts in place of a word is.
    const isOver =
      key !== null && end === start && before !== null && before.anchor !== before.head;
    if (isInside || (prefix < start + length && end > start) || isOver) {
      const last = Math.max(start + length, end) + grown;
      start = Math.min(start, prefix);
      length = last - start;
    } else if (end <= start) start += grown;
    // Enter is no edit of the text, and what is typed where the page's caret is goes there in any case.
    const isEnter = key?.key === "Enter" && !key.shift;
    const isThere = prefix === end && m.session.selKnown && sameSel(before ?? next, m.shown.page);
    const waits = waited || !(isInside || m.loose || isEnter || isThere);
    ({
      here: m.here,
      typed: m.typed,
      local: m.local,
    } = { here: start, typed: length, local: next.text });
    if (!waits) {
      m.shown.from = start;
      return { from: before ?? m.shown.page, target: next };
    }
    const into = (begins: number, most: number) => (offset: number) =>
      m.shown.from + Math.max(0, Math.min(most, offset - begins));
    return {
      from: eachEnd(before ?? next, into(was, long)),
      target: {
        text:
          text.slice(0, m.shown.from) +
          next.text.slice(start, start + length) +
          text.slice(m.shown.from + long),
        ...eachEnd(next, into(start, length)),
      },
    };
  };

  /**
   * The page kept the text Enter sent (it did not send it): edits of it that waited go now, and
   * the field is the person's again.
   */
  const release = (session: Session | null) => {
    const m = mark;
    dropMark();
    if (m === null || !isWaiting(m) || session !== m.session) return;
    session.before = null;
    session.dirty = true;
    commit(session, true);
  };
  /** Edits that waited are given up, and the field shows what the page was sent. */
  const dropWaiting = (session: Session) => {
    const m = markOf(session);
    if (m === null || !isWaiting(m)) return;
    dropMark();
    const caret = m.shown.from + Math.max(0, Math.min(m.typed, session.localSel.head - m.here));
    session.field.write(session.model.text, { anchor: caret, head: caret });
    session.localSel = { anchor: caret, head: caret };
  };
  /**
   * What the person does next is about what they see: before Enter, a press elsewhere or a key the
   * page handles, edits that waited go first. Where the page is not known to hold the text still
   * they are dropped, never sent to a field that may hold something else by now.
   */
  const settleWaiting = (session: Session) => {
    const m = markOf(session);
    if (m === null || !isWaiting(m)) return;
    if ((idle() || isKeptLong(m)) && pageText(session) === session.model.text) release(session);
    else dropWaiting(session);
  };
  const scheduleRelease = (ms = RELEASE_MS) => {
    if (releaseTimer !== null) clearTimer(releaseTimer);
    releaseTimer = setTimer(() => {
      releaseTimer = null;
      // An editor's text comes back also where the focus has gone from it.
      const session = watched();
      if (mark === null || session === null || mark.session !== session) return;
      if (session !== current && session.field.kind !== "editable") return;
      if (!idle()) {
        scheduleRelease(ms);
        return;
      }
      mark.answeredAt ??= now();
      if (session.field.kind === "editable" && mayClearIn(mark) > 0)
        return scheduleRelease(mayClearIn(mark));
      // In sight again by then, it may be cleared yet, and what was typed since stays apart from it.
      if (ms < RELEASE_MS && !isEmptied(session) && !isWaiting(mark)) return scheduleRelease();
      if (session.field.kind === "editable") {
        if (isEmptied(session)) {
          // Not known to have been sent by now (no acknowledgement showed the page cleared): the
          // page's copy is asked for and decides (patched); without one, the text is shown again
          // rather than let go, so it is never taken for the person deleting it.
          if (verify(session, true)) scheduleRelease();
          else {
            const kept = mark.guesses.find(({ did }) => did === "kept");
            if (kept) show(mark, kept);
            dropMark();
          }
          return;
        }
        if (!isWaiting(mark)) {
          // Long enough for the page to have cleared: what follows is the field as it is, and
          // nothing is typed back into a field that may have moved on to the next message.
          dropMark();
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
    }, ms);
  };
  /**
   * Asks for the page's copy of the editing host being edited, if it has focus here. While Enter's
   * text is cleared here, only the release decides (`decisive`): a page that clears late still
   * holds the text at first, and its copy would put it back here.
   */
  const verify = (session: Session, decisive = false) => {
    if (!decisive && isEmptied(session)) return false;
    const doc = session.field.element.ownerDocument;
    const focused = doc.activeElement;
    if (focused !== null && inField(session, focused))
      return options.reconcile?.(undefined, decisive) === true;
    // Not focused here (a press on the send button took focus): that editor's copy by its id.
    const id = nodeId(session);
    if (session.field.kind !== "editable" || id < 0 || !session.field.element.isConnected)
      return false;
    return options.reconcile?.(id, decisive) === true;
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
  /**
   * Whether it may be of this text: line breaks at the end are not in it, but for how many the text has,
   * where that is known: the gateway counts an editor's, and a text field's value has come here.
   */
  const isReport = (edit: EditState, { field, pageValue }: Session) => {
    const isValue = field.kind === "value" && editHash(pageValue) === edit.hash;
    const breaks = isValue ? breaksIn(pageValue) : edit.breaks;
    return (text: string) =>
      edit.hash === editHash(text) && (breaks === undefined || breaks === breaksIn(text));
  };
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
      : (undoneText(session) ??
        (session.field.text() === localText(session) ? session.model.text : session.field.text()));

  /** The page has told where it has its focus, after what went to the field in which one types on (`away`). */
  const settleAway = () => {
    const tab = options.tab();
    if (away === null || tab === null || lastAck === null) return;
    const { session, text, goes } = away;
    const { iseq, edit } = lastAck;
    const hasText = text !== null && iseq >= text;
    if (edit?.node === nodeId(session)) {
      if (hasText || options.outstanding(tab) === 0) away = null;
      return;
    }
    const isNowhere = pageFocus() === null || (hasText && edit === null);
    if (!goes || session.composing || !isNowhere) return;
    away = null;
    session.field.element.blur();
    if (text !== null) verify(session, true);
  };

  /** Sends a moved selection: arrows from the model's to the person's. */
  const syncSelection = (session: Session, beforeEnter = false) => {
    takeArrow(session);
    if (session.composing || (apartIn(session) !== null && !beforeEnter)) return;
    adoptDrift(session);
    const local = session.field.read();
    if (local.text !== session.model.text) return;
    session.localSel = { anchor: local.anchor, head: local.head };
    // An empty field has one place only, and after a Select All an editor takes no Enter there.
    if (local.text === "" || (session.selKnown && sameSel(local, session.model))) return;
    walk(session, local);
  };

  /**
   * What was on its way as one came into the field, as from the picture's hidden one, is put there behind the
   * caret: one that stood at the end stays there.
   */
  const goBehind = (session: Session) => {
    const { field, composing, localSel } = session;
    const [was, text] = [localText(session), field.text()];
    if (composing || markOf(session) !== null || options.outstanding(options.tab() ?? "") === 0)
      return;
    if (!text.startsWith(was) || Math.min(localSel.anchor, localSel.head) < was.length) return;
    field.write(text, atEnd(text));
  };
  const scheduleSelection = () => {
    if (selectionTimer !== null) clearTimer(selectionTimer);
    selectionTimer = setTimer(() => {
      selectionTimer = null;
      if (!active() || current === null || !engaged()) return;
      // The page has changed the field since, and the caret with it: its acknowledgement says where that is.
      if (options.outstanding(options.tab() ?? "") > 0 && hasDrifted(current)) return;
      syncSelection(current);
    }, SELECTION_SETTLE_MS);
  };

  /**
   * Enter broke the line of a text that the page had made something else of, as a list, or capitals: it has
   * more lines than with nothing done at Enter.
   */
  const hasMoreLines = ({ by, guesses }: EnterMark, breaks = 0) => {
    const kept = guesses.find(({ did }) => did === "kept");
    return by === "enter" && kept !== undefined && breaks > breaksIn(kept.page.text);
  };

  /** What the next Enter in the field will do, as far as this one tells. */
  const learnEnter = ({ session, isKept }: EnterMark, did: Did, isAtOnce = false) => {
    if (did === "kept") return;
    session.enter = did !== "broke" ? "sends" : isAtOnce && !isKept ? "breaks" : "breaks late";
    learned.set(learnedAs(session.field), session.enter);
    // The focus may be in the one that has come for it already.
    if (current?.field.kind === session.field.kind) current.enter = session.enter;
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
    const right = own?.guesses.filter((guess) => guess.page.text === page) ?? [];
    const guess = right.find(({ did }) => did !== "kept") ?? right[0];
    // The person's caret, where it is in the model's text, which has none of an edit that waits.
    const personSel =
      own !== null && isWaiting(own)
        ? eachEnd(session.localSel, (offset) =>
            Math.max(own.shown.from, offset - own.here + own.shown.from),
          )
        : session.localSel;
    const broken = brokenLines(old, page, personSel);
    const isMore = own !== null && !guess && hasMoreLines(own, breaksIn(page));
    // Of a line that was broken, or may have been, the page may have made a block.
    const broke = isMore ? own.guesses.find(({ did }) => did === "broke") : undefined;
    const block = broke
      ? inBlock(broke.page.text, page, eachEnd(session.localSel, inGuess(own!, broke)))
      : inBlock(old, page, personSel);
    // What is typed after a text that is gone here stands at its end, or where the page's caret is.
    const isAfter = own !== null && isEmptied(session) && page.endsWith(old);
    const pageSel = isAfter && sameSel(personSel, session.model) ? pageCaret(session, page) : null;
    const after = isAfter
      ? (pageSel ?? eachEnd(personSel, (offset) => offset + page.length - old.length))
      : null;
    // About to edit: the caret is where the person put it in what the field shows now.
    const sel = keepCaret
      ? session.field.read()
      : own !== null && guess
        ? eachEnd(session.localSel, inGuess(own, guess))
        : (broken ?? block ?? after ?? mapSel(old, page, personSel));
    let wanted: string | null = null;
    let caret = 0;
    const typed = own === null ? "" : typedSince(own);
    if (own !== null && guess?.did === "kept") {
      // Nothing came of it yet: the text is shown, and what was typed since stays apart from it.
      Object.assign(own, { shown: guess, here: guess.from, local: page, loose: false });
    } else if (own !== null && guess) {
      if (own.by === "enter") learnEnter(own, guess.did);
      dropMark();
    } else if (m !== null && !isMore && holds(typed, page)) {
      // The page holds nothing but (part of) what was typed after Enter: it took the sent text
      // away, and edits of it that waited go with it.
      caret = Math.max(0, Math.min(typed.length, session.localSel.head - m.here));
      if (restore && typed.trim() !== "" && page !== typed) wanted = typed;
      if (m.by === "enter") learnEnter(m, "sent");
      dropMark();
    } else if (own !== null && (broken !== null || isMore || own.by === "break")) {
      // Enter sent nothing: the text is the person's to edit again.
      if (own.by === "enter") learnEnter(own, "broke");
      dropMark();
    } else if (own !== null) {
      // The page changed its field otherwise (a rewrite, or text this replay showed stale): its
      // text wins, and stays apart from what follows it. Edits that waited are dropped (they
      // were planned against text the page does not hold).
      // Only what the person typed after Enter is theirs; the rest is the page's (its late
      // text included), and never typed again.
      const since = typed !== "" && page.endsWith(typed) ? typed : "";
      const from = page.length - since.length;
      const at = Math.max(0, sel.head - from);
      const shown: Guess = { did: "kept", page: { text: page, ...sel }, from, steps: [] };
      const sent = {
        ...sure({ text: since, anchor: at, head: at }),
        did: "sent" as const,
        from: 0,
      };
      const rest = { here: from, typed: since.length, local: page, loose: false };
      mark =
        page.slice(0, from).trim() === ""
          ? null
          : {
              ...{ session, by: own.by, iseq: own.iseq, at: own.at, answeredAt: own.answeredAt },
              guesses: [shown, sent],
              shown,
              ...rest,
            };
    } else if (m !== null) mark = null;
    note(
      `${old.length}->${page.length} mark=${m === null ? "none" : own !== null ? "own" : "orphan"} restore=${restore} wanted=${wanted?.length ?? "-"}`,
    );
    if (!keepCaret) writeIn(session, page, sel);
    session.localSel = { anchor: sel.anchor, head: sel.head };
    // Where the page's caret went with its own change is not known (an acknowledgement says).
    if (guess) setModel(session, guess.page);
    else setModel(session, { text: page, ...session.localSel });
    session.selKnown &&= guess !== undefined || block !== null;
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
      !reports(edit, session, text)
    )
      return null;
    // Offsets past a trailing line break are not reported.
    const { length } = normalizeEditableText(text);
    if (length !== text.length && Math.max(...edit.sel) >= length) return null;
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
      if (session.field.kind === "editable") {
        const edit = pageFocus();
        const isIt = edit?.node === nodeId(session);
        verify(session, isIt && !reports(edit, session, session.field.text()));
      } else {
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
    if (session === current) lookAtCaret(session);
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
        writeIn(session, page, pageSel);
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
    if (session.selKnown && sameSel(pageSel, session.model)) {
      // No menu of the page took it: its caret went along.
      if (session.arrowMoved) session.arrowed = false;
      return;
    }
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
    if (!session.arrowed) session.arrowMoved = false;
    if (forwardKey(session, event, true)) session.arrowed = session.arrowing = true;
  };

  /**
   * Enter (or Ctrl/Cmd+Enter): after every edit before it, with what the field shows. `isFull`: the
   * browser here has made no break of it, and the text stays as it is.
   */
  const sendEnter = (
    session: Session,
    mods: number,
    event: KeyboardEvent | null,
    isFull = false,
  ) => {
    const menu = menuOpenFor(session.field.element);
    const { arrowed } = session;
    settleWaiting(session);
    commit(session, true);
    syncSelection(session, true);
    const tab = options.tab();
    if (tab === null) return;
    if (away?.session === session && away.text === null) {
      // It would press the button. In an empty field it only breaks a line, if anything.
      if (breaksLine(session)) typeBreak(session, false);
      return;
    }
    // Up or Down may have taken the page's caret elsewhere, where its lines are others.
    const caret = session.composed && !menu ? caretPlace(session) : undefined;
    options.send({ ...enterMessage(session, tab, mods), ...(caret && { caret }) });
    session.composed = false;
    const iseq = options.lastStamped(tab);
    if (event !== null) forwarded.set(event.code || event.key, event);
    else options.send(keyMessage(tab, "up", "Enter", "Enter", mods));
    if (lab) lab.enters += 1;
    session.arrowed = false;
    if (menu || arrowed) session.rewritten = true;
    // Enter in a page menu picks from it: nothing is sent.
    if (menu) {
      if (lab) lab.menuKeys += 1;
      session.selKnown = false;
      if (!isEmptied(session)) dropMark();
      return;
    }
    if ((mods & Mod.Shift) !== 0) return;
    // The echo filter knows the page's clear by what Enter may have sent.
    if (session.field.kind === "editable") options.echo?.sent(editableFocus(session));
    if (session.field.text() !== session.model.text) return dropMark();
    // Another one before the page has told of the first goes on as the first does.
    const goesOn = session.enter === undefined && markOf(session)?.shown.did === "broke";
    const breaks = mods === 0 && (breaksLine(session) || goesOn);
    // A menu that says nothing of itself may have taken Up or Down before, and takes the Enter then.
    const isItemLeft = session.field.isInEmptyItem?.() === true;
    if (isItemLeft) session.rewritten = true;
    const isKept = isFull || (arrowed && !breaks) || isItemLeft;
    const did = isKept ? "kept" : breaks ? "broke" : emptiesAt(session);
    // The first Enter in a site's fields: what it does shows once, when it is known. The page's button may
    // not send yet as far as is known here, only because the text has not come to it.
    const isUnknown = session.enter === undefined && session.field.kind === "editable";
    const isNew = isUnknown && !isKept && !breaks;
    const waits = isNew || (did === "broke" && awaitsLayout(session));
    askLayout(session);
    entered(session, mods === 0 ? "enter" : "send", waits ? "kept" : did, iseq);
    if (waits && did !== "kept") showLater(did);
    if (mark !== null) Object.assign(mark, { isNew, ...(isFull && { loose: true }) });
    showModel(session);
    if (did === "broke") {
      if (lab) lab.edits += 1;
      session.native = true;
      holdEcho(session);
    }
  };

  /** Where the field is; null for one that is not shown. */
  const placeOf = ({ field }: Session): Place | null => {
    const box = field.element.getBoundingClientRect?.();
    if (!box?.width) return null;
    const [left, width] = [Math.round(box.left), Math.round(box.width)];
    const [top, bottom] = [Math.round(box.top), Math.round(box.bottom)];
    return { id: `${learnedAs(field)} ${left} ${width} ${bottom - top}`, left, width, top, bottom };
  };
  /**
   * Whether a break in the field shows with the layout that comes of it, in one step. It does as long as it
   * is not known what the page makes of a second line.
   */
  const awaitsLayout = (session: Session) => {
    if (asked !== null && now() - asked.at >= LAYOUT_CHANGE_MS) {
      staysAt(asked.id);
      asked = null;
    }
    const place = session.field.kind === "editable" && !markOf(session) ? placeOf(session) : null;
    if (place === null) return false;
    return leaves.has(place.id) || (!stays.has(place.id) && !session.model.text.includes("\n"));
  };
  const staysAt = (id: string) => {
    leaves.delete(id);
    stays.add(id);
  };
  const askLayout = (session: Session) => {
    letRowGo();
    const at = now();
    const place = placeOf(session);
    if (place === null) return;
    if (asked !== null && at - asked.at < LAYOUT_CHANGE_MS) return;
    asked = { ...place, at, breaks: breaksIn(session.model.text) };
  };
  /** The field here shows what an Enter `did` once the page has answered, or the person goes on. */
  const showLater = (did: Did) => {
    if (mark === null) return;
    const { session } = mark;
    mark.late = mark.guesses.find((guess) => guess.did === did);
    const until = now() + LAYOUT_MS;
    // Frame by frame: a page may move its field bit by bit (a transition).
    const wait = (ms = FRAME_MS) => {
      layoutTimer = setTimer(() => {
        layoutTimer = null;
        const m = markOf(session);
        // The page has its text still, and may clear it later: so it is here, until the person goes on.
        if (m?.isKept && m.late?.did === "sent") {
          if (now() < until - LAYOUT_MS + KEPT_MS) wait();
          else keepsText(m);
          return;
        }
        const isOver = now() >= until;
        // What the first Enter in a site's fields does shows with the page's answer, however late that is.
        const isAwaited = isOver && m?.late?.did === "sent" && session.enter === undefined;
        if (!isOver) lookAtLayout();
        else if (!isAwaited) showLate(session);
        if (markOf(session)?.late !== undefined && !session.composing)
          wait(isAwaited ? LAYOUT_MS : FRAME_MS);
      }, ms);
    };
    if (layoutTimer !== null) clearTimer(layoutTimer);
    wait();
  };
  /**
   * A line that goes round the end of the row is a second line as well, for which the page may give the
   * field another place, a round trip later: there it may be one again. Known to do so, the text stays in
   * its row until then.
   */
  const lookAtRow = (session: Session) => {
    if (session.field.kind !== "editable" || session !== current) return;
    const { text, anchor, head } = session.field.read();
    const isAtEnd = !text.includes("\n") && anchor === head && head === text.length;
    if (held !== null) {
      if (isAtEnd) return session.field.holdRow?.(true);
      letRowGo();
    }
    const last = row;
    row = text.includes("\n") ? null : placeOf(session);
    if (row === null || last === null || row.left !== last.left || row.width !== last.width) return;
    if (row.bottom - row.top < (last.bottom - last.top) * 1.5) return;
    const at = now();
    if (asked === null || at - asked.at >= LAYOUT_CHANGE_MS) asked = { ...last, at, breaks: -1 };
    if (!isAtEnd || !leaves.has(last.id)) return;
    row = last;
    const timer = setTimer(() => {
      staysAt(last.id);
      letRowGo();
    }, LAYOUT_MS);
    held = { session, timer };
    session.field.holdRow?.(true);
  };
  const letRowGo = () => {
    if (held === null) return;
    const { session, timer } = held;
    held = null;
    clearTimer(timer);
    session.field.holdRow?.(false);
  };

  /** The page may have given the field another place, for the line break that it was asked for. */
  const lookAtLayout = () => {
    if (asked === null || current === null) return;
    const place = placeOf(current);
    if (place === null) return;
    const m = markOf(current);
    // Up or down with both its edges: a second line moves one of them, or the two apart.
    const [up, down] = [place.top - asked.top, place.bottom - asked.bottom];
    const hasMoved =
      place.left !== asked.left ||
      place.width !== asked.width ||
      (m?.late !== undefined && up * down > 0);
    if (m?.late?.did === "sent") {
      // Its answer to the first Enter can come well after what it does for that: a line has been broken
      // where the page's own is here, or it has changed the text, which is held back, and moved the field.
      const broke = m.guesses.find(({ did }) => did === "broke");
      const here = current.field.text();
      const isHere = here === broke?.page.text;
      if (!isHere && !(hasMoved && asked.isTouched && here === m.local)) return;
      m.late = broke;
      if (isHere) showLate(current);
    }
    // Not known to leave its place, the field stays there with what the page has made of the key.
    if (m?.late?.did === "broke" && asked.isTouched && !leaves.has(asked.id)) showLate(current);
    const { text } = (m?.late ?? m?.shown)?.page ?? current.model;
    // Not for the text going, which it may do as well.
    const isBroken = breaksIn(text) > asked.breaks;
    if (!isBroken && m !== null) return;
    if (isBroken) {
      if (now() - asked.at >= LAYOUT_CHANGE_MS) staysAt(asked.id);
      else if (!hasMoved) return;
      else leaves.add(asked.id);
    }
    asked = null;
    letRowGo();
    if (m?.late?.did === "broke") showLate(current);
  };

  /** What a field shows that has probably been sent: an editing host is empty at once. */
  const emptiesAt = ({ field }: Session): Did =>
    // A reply is being written and nothing can join it: Enter sends nothing, the text stays.
    field.kind === "editable" && !sendBlockedFor(field.element) ? "sent" : "kept";
  /** The field here shows this, with the caret there unless the person has left it. */
  const writeIn = (session: Session, text: string, sel: Sel) =>
    session.field.write(text, sel, session !== current);
  /** The field here is given lines, or loses some, with the caret there. */
  const writeLines = (session: Session, text: string, sel: Sel) => {
    session.localSel = sel;
    writeIn(session, text, sel);
    if (session.field.kind === "editable" && session === current)
      options.broke?.(session.field, sel.head);
  };
  /** The field here shows the model, with its caret where that is once Enter has changed the text. */
  const showModel = (session: Session) => {
    const { text, anchor, head } = session.model;
    if (session.field.text() !== text) writeLines(session, text, { anchor, head });
  };

  /** Whether Enter is taken to break the line in the field, until the page has told. */
  const breaksLine = ({ field, enter }: Session) =>
    enter === undefined ? field.kind === "value" && !field.singleLine : enter !== "sends";
  /**
   * And the browser here makes that break: in a text area, not in an editing host (lineBreak), and not
   * while an edit waits, which goes first or not at all.
   */
  const breaksHere = (session: Session) =>
    session.field.kind === "value" &&
    breaksLine(session) &&
    localText(session) === session.model.text;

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
    session.unheard = false;
    // The page's changes do not find their nodes among those made here, and wait for its word.
    if (session.native) holdEcho(session);
    // Put back here (undoneText), its text is in nodes of this browser's making.
    session.undone = session.native = session.rewritten = true;
  };

  /** Shift+Enter in an editing host: sent as the key, a line break written here. */
  const lineBreak = (session: Session) => {
    commit(session, true);
    if (markOf(session) !== null) return typeBreak(session, true);
    syncSelection(session);
    if (session.field.text() !== session.model.text) return;
    const waits = awaitsLayout(session);
    const sent = sendOps(session, [{ t: "newline", shift: true }], null);
    if (session.field.isInEmptyItem?.()) {
      session.selKnown &&= sent;
      session.native = session.rewritten = true;
      holdEcho(session);
      return;
    }
    askLayout(session);
    if (!waits) return breakHere(session, sent);
    const page = replaceSelection(session.field.read(), "\n");
    const { anchor, text } = page;
    const iseq = options.lastStamped(options.tab()!);
    const broke: Guess = {
      ...{ did: "broke", page, from: anchor },
      steps: [{ iseq, text, did: "broke", by: "button" }],
    };
    const shown = sure(session.model);
    mark = {
      ...{ session, by: "break", iseq, at: now(), guesses: [broke], shown, loose: false },
      ...{ local: shown.page.text, here: shown.from, typed: 0 },
    };
    session.native = true;
    holdEcho(session);
    showLater("broke");
  };
  /** Text typed here in the browser's place. */
  const typeText = (session: Session, text: string, lastKey: Session["lastKey"] = null) => {
    const at = session.field.read();
    session.before = at;
    session.dirty = true;
    const next = replaceSelection(at, text);
    writeLines(session, next.text, { anchor: next.anchor, head: next.head });
    session.lastKey = lastKey;
    commit(session);
  };
  /** A line break as an edit like any other, sent as Shift+Enter (`isKey`) or as text. */
  const typeBreak = (session: Session, isKey: boolean) =>
    typeText(session, "\n", isKey ? { key: { key: "Enter", shift: true }, event: null } : null);
  /** The line break that was `sent` to the page, in the field here. */
  const breakHere = (session: Session, sent: boolean) => {
    const next = replaceSelection(session.field.read(), "\n");
    writeLines(session, next.text, { anchor: next.anchor, head: next.head });
    setModel(session, next);
    session.selKnown = sent;
    if (lab) lab.edits += 1;
    session.native = true;
    holdEcho(session);
  };

  /**
   * Enter, or a button pressed, may have sent the field: until the page tells what it did, that is open,
   * and the model is what the field is when it `did` this.
   */
  const entered = (
    session: Session,
    by: "enter" | "send" | "control",
    did: Did,
    iseq = options.lastStamped(options.tab()!),
  ) => {
    const open = markOf(session);
    const shown = open?.shown ?? sure(session.model);
    const next = branch(open?.guesses ?? [], shown, by === "enter" ? by : "button", iseq, did);
    if (next === null) return;
    dropMark();
    const { page, from } = next.shown;
    mark = {
      ...{ session, by, iseq, at: now(), ...next, loose: isKnown(session, next.shown) },
      ...{ local: page.text, here: from, typed: 0 },
    };
    // In an empty field the caret is where it is, and after the first break in one.
    if (next.shown.did === "sent" || shown.page.text === "") session.selKnown = true;
    setModel(session, page);
    note(`${by} ${shown.page.text.length}->${page.text.length} of ${next.guesses.length}`);
    scheduleRelease();
  };

  /** Whether what it shows is taken for what the page has, and any edit of it goes at once. */
  const isKnown = ({ enter }: Session, { did }: Guess) =>
    did === "nothing" || (did === "broke" && enter !== undefined && enter !== "sends");

  /** Where an offset of the field here is in a guess: what was typed since is the same in both. */
  const inGuess = (m: EnterMark, guess: Guess) => (offset: number) => {
    const { length } = guess.page.text;
    return offset >= m.here && offset <= m.here + m.typed
      ? Math.min(length, offset - m.here + guess.from)
      : mapOffset(m.local, guess.page.text, offset);
  };

  /**
   * The field here shows this guess from now on, and an edit that waited is given up. False where an IME
   * composes in text that it has otherwise: nothing is written into that, only around it.
   */
  const show = (m: EnterMark, guess: Guess): boolean => {
    const { session } = m;
    const { text } = guess.page;
    const [at, before] = [guess.from - m.here, session.before];
    if (session.composing) {
      if (at < 0) {
        // The lines before it were sent, and go; not where the letters are in one of them.
        const [gone, rest] = [m.local.slice(0, -at), m.local.slice(-at)];
        const isAfter = before !== null && Math.min(before.anchor, before.head) >= -at;
        if (rest !== text || !gone.endsWith("\n") || !isAfter) return false;
        if (!session.field.cutBefore) return false;
        session.field.cutBefore(-at);
      } else {
        const isAround =
          text.slice(at, at + m.local.length) === m.local && /^$|\n$/.test(text.slice(0, at));
        if (!isAround || !session.field.surround) return false;
        session.field.surround(text.slice(0, at), text.slice(at + m.local.length));
      }
    }
    lookAtCaret(session);
    session.localSel = eachEnd(session.localSel, inGuess(m, guess));
    if (before !== null) session.before = { text, ...eachEnd(before, inGuess(m, guess)) };
    if (!session.composing) writeLines(session, text, session.localSel);
    Object.assign(m, { shown: guess, here: guess.from, local: text });
    m.loose = isKnown(session, guess);
    setModel(session, guess.page);
    session.composed = session.native = session.unheard = true;
    note(`${guess.did} ${text.length}`);
    return true;
  };

  /**
   * An acknowledgement that covers an Enter tells what it did, however much was typed since, and however
   * many came after it.
   */
  const settleEnter = ({ iseq, edit }: SettledAck) => {
    const m = mark;
    // Nothing is known of Enter, and the page has its focus in no field any more, as one that takes it away
    // when it sends: its copy tells.
    const isUnknown = m?.by === "enter" && m.session.enter === undefined;
    if (isUnknown && edit === null && m.session.field.kind === "editable" && idle())
      return void verify(m.session, true);
    if (m === null || !edit || edit.hash === "" || edit.node !== nodeId(m.session)) return;
    const { session } = m;
    const isIt = isReport(edit, session);
    const { guesses, enter, kept: still } = told(m.guesses, iseq, isIt);
    // Of an Enter before the press on a button, whose text is open still.
    if (still && m.shown.did === "kept" && still.page.text !== m.shown.page.text)
      if (!show(m, still)) m.late = still;
    if (guesses.length === 0) {
      // Its copy has the text. And where nothing was typed since, what is here stays until then.
      const isMore = hasMoreLines(m, edit.breaks);
      const isOther = m.late?.did === "sent" && enter === undefined && iseq >= m.iseq;
      if (isMore) learnEnter(m, "broke");
      if ((isOther || (isMore && isEmptied(session))) && idle()) {
        delete m.late;
        verify(session, true);
      }
      if (enter === "kept" && iseq >= m.iseq) {
        m.isKept = true;
        // Where a line breaks at once, this one did not: the text is sent, and goes a moment later.
        // Nor one that was taken to, as the page moved the field.
        const isNew = session.enter === undefined && session.field.kind === "editable";
        const isTaken = session.enter === "breaks" || isNew;
        const sent = m.guesses.find(({ did }) => did === emptiesAt(session));
        if (m.shown.did === "broke" && isTaken && sent) if (!show(m, sent)) m.late = sent;
      }
      const cleared = clearedLate(m.guesses, iseq, isIt);
      if (cleared === null) return;
      const { guess, left } = cleared;
      if (m.by === "enter") learnEnter(m, "sent");
      m.guesses = [guess];
      if (guess !== m.shown && !show(m, guess)) return void (m.late = guess);
      // What it took of what was typed is typed again once nothing more is on its way.
      if (session === current && idle()) pageChanged(session, left, true);
      return;
    }
    if (enter !== undefined) learnEnter(m, enter, true);
    m.guesses = guesses;
    // The page has broken the line, and the layout for that is on its way.
    const isAwaited =
      m.late?.did === "broke" && layoutTimer !== null && asked !== null && leaves.has(asked.id);
    delete m.late;
    // What a later one did is open still, but likely the same.
    const isOpen = iseq < m.iseq;
    const isButton = m.by === "control" || m.by === "past";
    const sends = isButton ? "kept" : emptiesAt(session);
    const likely = m.by === "enter" && breaksLine(session) ? "broke" : sends;
    const right =
      (isOpen ? guesses.find(({ did }) => did === likely) : null) ??
      (guesses.includes(m.shown) ? m.shown : guesses.find(({ did }) => did === m.shown.did)) ??
      guesses[0]!;
    if (isOpen || guesses.some(({ page }) => page.text !== right.page.text)) {
      if (right !== m.shown && !show(m, right)) m.late = right;
    } else if (right === m.shown && isWaiting(m)) {
      // Known to be the page's, the text is the person's to edit again.
      if (!session.composing) release(session);
    } else if (right === m.shown || (!isAwaited && show(m, right))) dropMark();
    else m.late = right;
    lookAtLayout();
  };
  /** An IME is done with its word: what the page told meanwhile shows now. True where something does. */
  const showLate = (session: Session): boolean => {
    const m = markOf(session);
    if (m?.late === undefined || session.composing) return false;
    const { late } = m;
    delete m.late;
    if (!m.guesses.includes(late) || !show(m, late)) return false;
    if (m.guesses.every(({ page }) => page.text === late.page.text)) dropMark();
    return true;
  };

  /**
   * The field being edited goes on in `element`, which stands in its place and may lack what was
   * typed last: the page has that, or will have it, at the caret the model says. Unless
   * it `isBehind`, what it holds is the page's word.
   */
  const goOnIn = (old: Session, element: HTMLElement, isBehind = true): Session | null => {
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
    const text = localText(old);
    if (mark?.session === old) mark.session = session;
    if (personIn === old.field.element) personIn = element;
    sessions.set(element, session);
    // Before it is written, which may bring the focus to it.
    current = session;
    if (isBehind) field.write(text, old.localSel);
    scheduleSync();
    return session;
  };
  /**
   * The page has put the field being edited in another place, as for a composer that gets wider with its
   * second line: the replay has it anew, and typing goes on in it as if it had stayed.
   */
  const follow = (old: Session, id: number, hadFocus: boolean) => {
    const element = options.nodeFor?.(id) as HTMLElement | null | undefined;
    if (!element?.isConnected) return;
    // The letters of a composition stay, which has ended with the old one.
    if (old.composing) commit(old, true);
    const isBehind = options.outstanding(options.tab() ?? "") > 0;
    const session = goOnIn(old, element, isBehind);
    if (session === null) return;
    if (hadFocus) element.focus({ preventScroll: true });
    if (isBehind) holdEcho(session);
    const { text } = session.field.read();
    const end = { anchor: text.length, head: text.length };
    session.field.write(text, text === localText(session) ? session.localSel : end);
    note(`followed ${session.model.text.length}`);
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
    current = asked = row = null;
    letRowGo();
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

  /**
   * A line break was left to the browser, and none came of it, as in a text area that is full: the page
   * gets its Enter all the same.
   */
  const unbroken = () => {
    const session = current;
    const last = session?.lastKey ?? null;
    if (session === null || last?.key.key !== "Enter") return;
    session.lastKey = session.before = null;
    const tab = options.tab();
    if (!last.key.shift) sendEnter(session, 0, null, true);
    else if (tab !== null) sendKeyPress(options.send, tab, "Enter", "Enter", Mod.Shift);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.isTrusted || !active()) return;
    unbroken();
    const session = sessionAt(event.target);
    if (session === null) return;
    const altGraph = event.getModifierState?.("AltGraph") === true;
    const shortcut = (event.ctrlKey || event.metaKey) && !altGraph;
    const undoes = shortcut && !event.altKey && /^[yz]$/i.test(event.key) && pageUndoes(session);
    // Neither goes on in what an Enter has left: an undo takes back what that did.
    if (MODIFIER_KEYS.has(event.key) || undoes) personActs(session.field.element);
    else typesOn(session, !typesText(event));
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
          setTimer(unbroken, 0);
          return;
        }
      event.preventDefault();
      sendEnter(session, eventMods(event), event);
      return;
    }
    if ([...event.key].length === 1 && !shortcut) {
      session.lastKey = { key: { key: event.key, shift: event.shiftKey }, event };
      // One of its own, be it the same as a word that was sent in the middle.
      session.cutAt = Number.NEGATIVE_INFINITY;
      return;
    }
    session.lastKey = null;
    if (/^Arrow(Up|Down)$/.test(event.key) && !shortcut && !event.shiftKey && !event.altKey) {
      sendArrow(session, event);
      return;
    }
    if (undoes) {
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
    unbroken();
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
    const isLast = isOfCutWord(session, event);
    session.cutAt = Number.NEGATIVE_INFINITY;
    if (isLast) return event.preventDefault();
    const isWritten = typesOn(session, event.inputType.startsWith("delete"));
    takeArrow(session);
    session.arrowed = false;
    const type = event.inputType;
    const isBreak = type === "insertParagraph" || type === "insertLineBreak";
    if (!isBreak) unbroken();
    const composing = event.isComposing || session.composing;
    if (/^history/.test(type) && (composing || pageUndoes(session))) {
      // From a menu or a gesture, without a key; or past an IME, whose letters the page has not got
      // yet: the composition goes on, as the browser would leave its caret in the wrong place.
      event.preventDefault();
      if (!composing) undo(session, type === "historyRedo");
      return;
    }
    undoing = null;
    // Written just now, without a key before it: the browser would type where its caret was.
    if (isWritten && type === "insertText" && event.data !== null) {
      event.preventDefault();
      return typeText(session, event.data);
    }
    session.field.password?.editing();
    if (isBreak && !composing) {
      // A soft keyboard's Return comes without a key event.
      if (session.lastKey?.key.key !== "Enter" && breaksHere(session)) {
        session.lastKey = { key: { key: "Enter", shift: false }, event: null };
        setTimer(unbroken, 0);
      }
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
    if (!event.isComposing && !session.composing) captureBefore(session);
    // A browser would take the line out of an empty editor, which keeps one.
    if (type.startsWith("delete") && session.field.kind === "editable")
      if (session.field.text() === "") return event.preventDefault();
    session.dirty = true;
    holdTyping(session, type);
  };
  const onInput = (event: Event) => {
    const edit = event as InputEvent;
    if (!edit.isTrusted || !active()) return;
    const session = sessionAt(edit.target, edit);
    if (session === null) return;
    session.field.password?.edited();
    session.dirty = true;
    holdTyping(session, edit.inputType);
    if (edit.isComposing) {
      session.composing = session.composed = true;
      session.word = edit.data ?? "";
      session.cutAt = Number.NEGATIVE_INFINITY;
      return lookAtRow(session);
    }
    // Some keyboards end a composition with input alone.
    session.composing = false;
    commit(session);
    showLate(session);
    lookAtRow(session);
  };
  const onCompositionStart = (event: CompositionEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    typesOn(session);
    if (unnamedKey !== null) unnamedKey.composed = true;
    takeArrow(session);
    session.arrowed = false;
    captureBefore(session);
    session.composing = session.composed = true;
    session.dirty = true;
    session.cutAt = Number.NEGATIVE_INFINITY;
    session.lastKey = null;
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    if (!active()) return;
    if (unnamedKey !== null) unnamedKey.composed = true;
    // One that ends after its focus went (Safari) was committed with that.
    const session = current;
    if (session === null || !inField(session, event.target) || !session.composing) return;
    session.composing = false;
    commit(session);
    showLate(session);
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!event.isTrusted || !active()) return;
    const session = sessionAt(event.target);
    if (session === null) return;
    typesOn(session);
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
    if (event.type !== "mousedown") touchedAt = now();
    if (session !== null) showBreak(session);
    const pressed = hybridFieldElement(event.target);
    if (pressed !== null) personActs(pressed);
    if (pressed === away?.session.field.element) away = null;
    if (session === null) return;
    if (inField(session, event.target)) {
      session.cutAt = Number.NEGATIVE_INFINITY;
      // A press that reaches the page puts its caret under the pointer, not where it is here.
      if (event.type === "mousedown" && !localPressAt(event.target)) session.selKnown = false;
    }
  };
  const onPressElsewhere = (event: Event) => {
    const { target, type } = event;
    if (!event.isTrusted || !isElement(target)) return;
    if (type === "mousedown") {
      // One types on after sending, and a phone's keyboard stays: so does the focus in an editor, as in
      // chats. A form has it on its button then, and the keys that come are not for its field.
      const isEditor = current?.field.kind === "editable" && !inField(current, target);
      if (active() && isEditor && pressSends(target)) event.preventDefault();
      // A tap comes as a click as well.
      if (now() - touchedAt < CLICK_AFTER_TAP_MS) return;
    }
    pressedElsewhere(target, type !== "mousedown");
  };
  /** Whether this is what a keyboard makes of a word that was sent in the middle: not composed, and whole. */
  const isOfCutWord = ({ word, cutAt }: Session, { inputType, data, isComposing }: InputEvent) =>
    now() - cutAt < LATE_WORD_MS &&
    !isComposing &&
    /^insert(ReplacementText|Text|FromComposition)$/.test(inputType) &&
    (data == null || isMadeOf(word, data));
  /** A press on a button elsewhere (a send button) may send the field, as Enter does. */
  const pressedElsewhere = (target: Element, isTap = false) => {
    if (!active() || current === null || inField(current, target)) return;
    if (target.closest(SEND_CONTROLS) === null) return;
    const session = current;
    // What the person typed before the press is part of what it sends.
    commit(session, true);
    settleWaiting(session);
    // Only a control that says it sends empties the field here; any other press may send it.
    const sends = pressSends(target);
    if (session.composing && !sends) return;
    // Once it has the page's focus, the page's caret cannot follow the person's any more.
    if (sends) syncSelection(session, true);
    // After an Enter that emptied it, another control is not taken to send.
    if (!sends && isEmptied(session)) return;
    const did = sends ? emptiesAt(session) : "kept";
    entered(session, sends ? "send" : "control", session.composing ? "kept" : did);
    if (mark !== null && session.composing) {
      // The word is sent as it stands. The IME of a field that has the focus still, as an editor, or any on a
      // picture, would go on with it: its composition ends as the field is written, and its next letters are
      // of the next message.
      mark.late = mark.guesses.find((guess) => guess.did === did);
      session.composing = false;
      showLate(session);
      if (session.field.kind === "value") {
        const { text, anchor, head } = session.field.read();
        session.field.write("", { anchor: 0, head: 0 });
        session.field.write(text, { anchor, head });
      }
    }
    showModel(session);
    if (!sends) return;
    away = { session, text: null, goes: isTap };
    // The page's answer is of its button, and says nothing of a message that it has not taken: its copy does.
    if (session.field.kind === "editable") scheduleRelease(KEPT_MS);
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

  /**
   * What the page's field that has come in place of the one of `from` will hold, with `here` in it by now:
   * what it had as the page told last, and all that is on its way since. What the page had taken by then and
   * is not here went nowhere, as it had no field for it. Null where that does not come to what is here.
   */
  const inNext = (from: Session, target: Element, here: string): FieldState | null => {
    const tab = options.tab();
    if (tab === null) return null;
    const inputs = options.onItsWay(tab);
    const sends = (input: InputUp) =>
      input.t === "ptr" ||
      (input.t === "key" &&
        input.key === "Enter" &&
        !(input.mods & Mod.Shift) &&
        !breaksLine(from));
    /** `isAll`: the page has all of them; else the first may have come to it before its field. */
    const reached = (start: string, isAll: boolean): FieldState | null => {
      let field = atEnd(start);
      // Where in all of them that field may begin, and whether it has come to what is here by then.
      let begins = [{ at: 0, isHere: start === here }];
      for (const input of inputs) {
        const next = sends(input) ? atEnd("") : playInput(field, input);
        if (sends(input)) begins = [{ at: 0, isHere: begins.some(({ isHere }) => isHere) }];
        else if (next === null) {
          if (isAll) return null;
          begins = [];
        }
        field = next ?? atEnd("");
        const { text, anchor, head } = field;
        while (begins.length > 0 && begins.at(-1)!.at > Math.min(anchor, head)) begins.pop();
        const it = begins.find(({ at }) => at === text.length - here.length);
        if (it && text.endsWith(here)) it.isHere = true;
        if (!isAll && begins.at(-1)?.at !== text.length)
          begins.push({ at: text.length, isHere: here === "" });
      }
      const at = begins.find(({ isHere }) => isHere)?.at;
      if (at === undefined) return null;
      return { text: field.text.slice(at), anchor: field.anchor - at, head: field.head - at };
    };
    const edit = lastAck?.iseq === options.lastStamped(tab) - inputs.length ? lastAck.edit : null;
    if (edit?.node === options.getNodeId(target)) {
      const breaks = (edit.breaks ?? 0) - breaksIn(here.slice(0, edit.len));
      const start = here.slice(0, edit.len + Math.max(0, breaks));
      const field = editHash(start) === edit.hash ? reached(start, true) : null;
      if (field !== null) return field;
    }
    return reached("", false);
  };
  const carry = (target: Element, page: FieldState | null) => {
    const session = active() ? sessionAt(target) : null;
    if (session === null || session.composing || page === null) return;
    // Every input acknowledged, the replay shows the page's field: what is not there went nowhere.
    if (idle()) return;
    pageHolds(session, page);
    coming = session;
    edited.add(session);
    note(`carried ${page.text.length}`);
  };
  /**
   * The page has told more of its field that has come for the next message: what it had taken before that
   * was there went nowhere, and goes here.
   */
  const settleNext = ({ edit }: SettledAck) => {
    const session = coming;
    const tab = options.tab();
    if (session === null || tab === null) return;
    if (session !== current || markOf(session) !== null) return void (coming = null);
    const isThere = edit?.node === nodeId(session);
    // One in which the page has no focus is let go as a whole (settleAway).
    if (personDirty(session) || (away?.session === session && !isThere)) return;
    const { text, anchor, head } = session.model;
    const rest = options
      .onItsWay(tab)
      .reduce<FieldState | null>((at, input) => at && playInput(at, input), atEnd(""));
    if (rest === null || !text.endsWith(rest.text)) return;
    const had = text.slice(0, text.length - rest.text.length);
    // The page tells how long its text is, without the breaks at its end: only one end of this can be that.
    const { length } = normalizeEditableText(had);
    let gone = had.length;
    if (isThere) gone = length - edit.len;
    if (isThere && edit.len === 0) gone = Math.max(length, had.length - (edit.breaks ?? Infinity));
    if (gone < 0 || (isThere && editHash(had.slice(gone)) !== edit.hash)) return;
    if (gone === 0 && isThere) coming = null;
    if (gone === 0) return;
    const to = (offset: number) => Math.max(0, offset - gone);
    pageHolds(session, { text: text.slice(gone), anchor: to(anchor), head: to(head) });
    note(`${gone} went nowhere`);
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
      if (current?.field.element.ownerDocument === doc) holdEcho(current);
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
      return active() && current !== null && pressSends(target);
    },
    remoteFocus(focus) {
      remoteFocusId = focus === null || !focus.editable ? null : focus.id;
      if (remoteFocusId === null) settleAway();
    },
    pageMutation(ids) {
      const session = watched();
      if (!active()) return;
      if (session === null || session.field.kind !== "editable") {
        note(`page mutation: no session`);
        return;
      }
      const host = session.field.element;
      // Nodes this replay never got (or lost) are known by the ids once seen inside it.
      const touched = ids.some((id) => {
        if (hostIds.has(id)) return true;
        const node = options.nodeFor?.(id) ?? null;
        return node !== null && (node === host || host.contains(node));
      });
      if (!touched) return;
      if (asked !== null) asked.isTouched = true;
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
      // One that was just left shows the page's once that has all that was typed (settleLeft).
      const isLate = edited.has(session) && options.outstanding(options.tab() ?? "") > 0;
      return editing || isLate;
    },
    settled(ack) {
      if (!active()) return;
      if (ack.final && !ack.fenced) dispatchUntil = now() + DISPATCH_WAIT_MS;
      if (ack.mode === "page") lastAck = ack;
      const tab = options.tab();
      // The press and its release are at most the two after that number: an answer to a later one is of them, too.
      if (mark !== null && tab !== null)
        if (options.outstanding(tab) === 0 || ack.iseq >= mark.iseq + 2) mark.answeredAt ??= now();
      if (ack.mode === "page") {
        settleEnter(ack);
        settleNext(ack);
      }
      settleAway();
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
        !isEmptied(session)
      ) {
        const isOther = editHash(session.field.text()) !== edit.hash || session.rewritten;
        if (!isOther && !session.native) return;
        // The same text, edited here natively, is in nodes of this browser's making: the page's
        // own nodes are taken, so that its later changes (a clear after sending) apply here.
        const asked = options.reconcile?.(undefined, isOther) === true;
        note(`reconcile ${asked}`);
      }
    },
    playing() {
      const session = watched();
      if (session === null) return () => {};
      const { element, kind } = session.field;
      const at = element.ownerDocument.getSelection?.()?.anchorNode;
      const wasIn = at != null && element.contains(at);
      if (session === current && (wasIn || kind === "value")) lookAtCaret(session);
      const id = nodeId(session);
      const focused = element.ownerDocument.activeElement;
      const hadFocus = focused !== null && inField(session, focused);
      return () => {
        if (session === current && !element.isConnected) follow(session, id, hadFocus);
        lookAtLayout();
        if (kind !== "editable" || !element.isConnected) return;
        session.field.tidy?.();
        const text = session.field.text();
        if (isLeft(session, text) || isLineMore(session, text))
          writeIn(session, localText(session), session.localSel);
        if (session !== current || !wasIn) return;
        if (hasDrifted(session)) return goBehind(session);
        // Its node may be there still with less text, as where the page makes two lines of one.
        const isMoved = !session.composing && !sameSel(session.field.read(), session.localSel);
        if (at.isConnected && !isMoved) return;
        session.field.write(localText(session), session.localSel);
        session.composed = true;
      };
    },
    replayApplied() {
      if (!active() || current === null || current.field.kind !== "editable") return;
      syncPage();
    },
    look(id) {
      if (active() && current !== null && !current.composing) lookAtCaret(current);
      looked = current;
      const tab = options.tab();
      return remoteFocusId === id && tab !== null && options.pressOutstanding?.(tab) !== true;
    },
    patched() {
      if (!active()) return;
      const session = watched();
      note(`patched ${session?.field.text().length ?? -1}`);
      // The focus came to the field with its new nodes, and the caret after it.
      if (session !== null && session === current && session !== looked) lookAtCaret(session);
      if (session !== null && session.field.kind === "editable") rememberIds(session);
      const m = session === null ? null : markOf(session);
      if (session !== null && m !== null && !isWaiting(m) && !session.composing) {
        // The page's copy is here now, with the empty lines at its end: it decides what Enter did, or
        // shows the text again that the page has kept.
        const text = session.field.text();
        const right = m.guesses.filter((guess) => guess.page.text === text);
        const guess = right.find(({ did }) => did !== "kept") ?? right[0];
        if (guess) {
          if (guess !== m.shown) show(m, guess);
          if (guess.did !== "kept" && idle()) {
            if (m.by === "enter") learnEnter(m, guess.did);
            dropMark();
          }
        }
      }
      const check = releaseCheck;
      releaseCheck = false;
      if (
        session !== null &&
        mark !== null &&
        mark.session === session &&
        isWaiting(mark) &&
        session.field.text() === session.model.text
      ) {
        // The page still holds the sent text: the edits of it that wait are shown, and sent at the release.
        session.native = false;
        writeIn(session, mark.local, session.localSel);
        if (check) return release(session);
      }
      if (session !== null && session.field.kind === "editable") {
        session.native = session.rewritten = false;
        // The patch puts the caret back by its distance from the end: the person's goes back.
        if (
          session === current &&
          !session.composing &&
          session.field.text() === localText(session)
        )
          session.field.write(session.field.text(), session.localSel);
      }
      syncPage(true);
      lookAtLayout();
    },
    idle,
    takesCopy: () => idle() && now() >= dispatchUntil,
    composing: () =>
      current !== null && current.composing && current.field.text() !== localText(current),
    flush() {
      if (!active() || current === null) return;
      showBreak(current);
      commit(current, true);
      settleWaiting(current);
    },
    carry: (target, text) => carry(target, atEnd(text)),
    handOver(gone, target) {
      if (!active()) return false;
      const from = sessions.get(gone);
      if (from === undefined) return false;
      // Not gone yet: only what was typed since it sent goes on.
      if (gone.isConnected && !/^(enter|send)$/.test(markOf(from)?.by ?? "")) return false;
      sessions.delete(gone);
      // The same one, in another place: gone on in already (playing).
      if (
        current?.field.element === target &&
        nodeId(from) >= 0 &&
        nodeId(from) === nodeId(current)
      )
        return true;
      const tab = options.tab();
      const m = markOf(from);
      const text = fieldFor(target)?.text() ?? "";
      // Mounted for the line that Enter broke, it holds the text; any other is for what was sent.
      const isKept = ({ did }: { did: Did }) => did === "broke" || did === "kept";
      const same = m?.guesses.find(
        (guess) => isKept(guess) && guess.steps.some((step) => isKept(step) && step.text === text),
      );
      if (m !== null && m.by !== "break" && same === undefined) {
        if (m.by === "enter" && text === "") learnEnter(m, "sent");
        const next = inNext(from, target, text);
        // A button that says nothing of sending has nothing to do with it; and one that sends has where
        // no more is in it than was typed since.
        if (m.by !== "enter" && !(m.by === "send" && (next !== null || text === ""))) return false;
        carry(target, next ?? atEnd(typedSince(m)));
        const session = current;
        if (session?.field.element !== target || tab === null) return true;
        // The page may have mounted it without its focus, and has told of that if it has it there.
        const isThere = remoteFocusId === nodeId(session);
        // No key goes to a page without it, to find its caret: a Select All would take the whole page.
        session.selKnown ||= !isThere;
        away = isThere ? null : { session, text: options.lastStamped(tab) + 1, goes: true };
        return true;
      }
      if (m !== null && m.by !== "enter" && m.by !== "break") return false;
      if (m !== null && same?.did === "broke") show(m, same);
      if (tab === null || (m === null && options.outstanding(tab) === 0)) return false;
      // With none of the texts that the editor before had, it is one for the next message.
      const isOld = text !== "" && [...from.texts, from.model.text].includes(text);
      if (m === null && from.field.kind === "editable" && !isOld) {
        const next = inNext(from, target, text);
        // One with a text that does not come of what was typed is the same, which writes it otherwise.
        if (next !== null || text === "") {
          carry(target, next);
          return true;
        }
      }
      const session = goOnIn(from, target as HTMLElement, !idle() || text === localText(from));
      if (session !== null) holdEcho(session);
      note(`went on ${from.model.text.length}`);
      return session !== null;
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
      if (layoutTimer !== null) clearTimer(layoutTimer);
      letRowGo();
      dropMark();
      current = null;
    },
  };
}
