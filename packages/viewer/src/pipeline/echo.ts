/**
 * Local-echo typing filter.
 *
 * Plain value controls suppress rrweb INPUT echoes and reconcile their scalar `.value` on decay.
 * Contenteditables edit natively too, but their value is a DOM subtree: suppress only rrweb
 * MUTATION records addressed into the active subtree, and only within the echo window after local
 * typing; later authoritative mutations flow. Never attempt a `.value` snap for contenteditable.
 * Clear the node map on resync (register onReset).
 *
 * What was suppressed is remembered. When typing settles (or on blur), text the page has that
 * this editor lacks, or text it removed that this editor still shows, means the two went apart,
 * and the filter asks for a reconcile. So does a later mutation naming a node whose addition was
 * suppressed: this replay never got that node, so it cannot apply the change.
 *
 * One change is not waited for: the page taking away the text that Enter just sent (a chat
 * composer clearing itself after sending). Held back until typing settles, the replay showed the
 * sent message in the composer while the next one was typed after it; the reconcile is asked for
 * as soon as that change arrives.
 *
 * While this viewer drives, input acks (`acks`) say when typing has settled: a field stays held
 * while any input is unacknowledged, until the final ack after its last input has settled
 * (input/input-seq.ts). That ack carries the hash of what the page's field holds, compared with what
 * this replay's field holds after it has applied everything before the ack: equal, and the two are
 * provably in step, so what was held back is dropped; different, and the reconcile is asked for at
 * once. An ack that covers Enter with the page's field empty, while this one still shows text, is
 * the page having sent and cleared it. ACK_LIVENESS_MS is only a ceiling for a final ack that never
 * comes, as nothing was sent; input that was is waited for, also over a lost connection.
 * A final ack the gateway could not fence (a page that did not answer in time) says nothing about
 * the page's field: the filter then goes by the time since the last key (DECAY_MS) until a fenced
 * ack comes again.
 */
import {
  EventType,
  IncrementalSource,
  editHash,
  editableText,
  normalizeEditableText,
  type eventWithTime,
} from "@mirror/protocol";
import { compact } from "../input/hybrid-plan";
import type { SettledAck } from "../input/input-seq";
import {
  deepActiveElement,
  isContenteditableEchoField,
  isEchoField,
  isValueEchoField,
  type EditableFocus,
} from "../input/keys";
import type { RebuildRestoreHook } from "../rebuild-restore";
import type { PipelineCtx, Stage } from "./index";
import {
  clearsSentText,
  collectSerializedNodeIds,
  diverged,
  forgetSubtree,
  noSuppressedEdits,
  recordAddedTexts,
  serializedText,
  subtreeText,
  type SuppressedEdits,
} from "./suppressed-edits";

interface EditingState {
  element: HTMLElement;
  lastKeyTs: number;
  pendingServerValue?: string;
  subtreeNodeIds?: Set<number>;
  timer: ReturnType<typeof setTimeout> | null;
  /** What the page did to this editor that its replay did not see, while typing. */
  suppressed?: SuppressedEdits;
  /** Ack mode: held until the final ack covering `watermark` settles. */
  awaiting?: boolean;
  /** Ack mode: the newest input sent when this field was last typed into. */
  watermark?: number;
}

interface EchoRestoreState {
  nodeId: number;
  value: string;
  lastKeyTs: number;
  pendingServerValue?: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: "forward" | "backward" | "none" | null;
}

// @rrweb/types MouseInteractions.Focus/Blur. Protocol intentionally exports only the frozen rrweb
// event surface, so keep these replay-internal discriminators local to the viewer.
const MOUSE_INTERACTION_FOCUS_EVENTS = new Set([5, 6]);
/** Without acks, typing has settled this long after the last key. */
const DECAY_MS = 1_000;
/** How long an applied text change may still wait in the replay buffer. */
const PASSED_TEXT_MEMORY_MS = 3_000;
/** A reconcile the runtime could not send yet is asked for again this often, this many times. */
const RECONCILE_RETRY_MS = 1_000;
const RECONCILE_RETRIES = 30;
/** How long after Enter the page taking the editor's text away counts as it sending that text. */
const SENT_CLEAR_MS = 5_000;
/**
 * Ack mode: a field typed into is let go after this long without its final ack, once every input is
 * acknowledged (nothing may have been sent for what was typed). */
export const ACK_LIVENESS_MS = 3_000;
/** Acks kept while an IME composes; the newest matter. */
const MAX_ACKS_DURING_COMPOSITION = 16;

/** The input acks the filter follows, for the tab in view (input/input-seq.ts). */
export interface EchoAcks {
  /** This viewer drives: acks decide the editing window. */
  enabled(): boolean;
  subscribe(listener: (settled: SettledAck) => void): () => void;
  /** Inputs sent and not yet settled. */
  outstanding(): number;
  /** The newest iseq sent. */
  lastStamped(): number;
}

export interface EchoFilter extends Stage {
  setFocused(focus: EditableFocus | null): void;
  input(focus: EditableFocus): void;
  /** Enter went out in an editing host, and may have sent its text. */
  sent(focus: EditableFocus): void;
  getFocused(): EditableFocus | null;
  /** True when a field was typed into less than `ms` ago. */
  typingWithin(ms: number): boolean;
  /**
   * The focused editor was brought back in step with the page in place (editable-patch.ts): what
   * held the two apart is settled, and the next divergence asks for a reconcile again.
   */
  settled(): void;
  /** The replay's IME composition ended: acks that settled during it are acted on now. */
  compositionEnded(): void;
  reset(): void;
  restoreHook: RebuildRestoreHook<EchoRestoreState>;
}

export interface EchoFilterOptions {
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  /**
   * A contenteditable's replay went apart from the page; once until the next reset. Returns false
   * when nothing could be sent (no input to this tab right now): it is asked again later. `isOther`: the
   * page's text is another, not only its nodes.
   */
  onContenteditableReconcile?: (isOther: boolean) => boolean | void;
  /** The replay's node for an rrweb id, to compare local text with what the page reports. */
  nodeFor?: (id: number) => Node | null;
  /** Input acks: with `enabled()`, they decide when typing has settled instead of DECAY_MS. */
  acks?: EchoAcks;
  /**
   * An IME composition is open in the replay. With acks, a field is then not brought back in step
   * (that would end the composition and lose its text): acks that settle meanwhile are kept, and
   * acted on at compositionEnded().
   */
  composing?: () => boolean;
  /**
   * A field's echo window closed: `ms` after its last key, by an ack, the ack mode's liveness
   * ceiling, or the decay timer (inputlab).
   */
  onWindowClosed?(closed: { nodeId: number; ms: number; how: "ack" | "liveness" | "decay" }): void;
  /**
   * A text field's value in the page's stream (rrweb Input): true when someone else takes it
   * (hybrid input shows the page's value itself, once the page has acknowledged every input), and
   * the replay does not apply it.
   */
  ownsValue?(nodeId: number, text: string): boolean;
  /** Every page change of the document's nodes (the ids it removes, adds under, changes), as it comes. */
  onMutation?(ids: readonly number[]): void;
}

/** A field's text as the page's editHash sees it. */
export function localFieldText(element: HTMLElement): string {
  if (isValueEchoField(element)) return element.value;
  return (element as { childNodes?: unknown }).childNodes === undefined
    ? (element.textContent ?? "")
    : editableText(element);
}

export function createEchoFilter(options: EchoFilterOptions = {}): EchoFilter {
  const now = options.now ?? Date.now;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const nodeFor = options.nodeFor ?? (() => null);
  const acks = options.acks;
  /**
   * The last final ack settled without a fence (dispatch only): the page's field is not known, so
   * the timers decide until a fenced ack comes again.
   */
  let timersFallback = false;
  const ackMode = () => acks?.enabled() === true && !timersFallback;
  /** Acks settled while an IME composed, acted on once it ends. */
  const duringComposition: SettledAck[] = [];
  /** Input is on its way, or waits for a lost connection: its acknowledgement comes, however late. */
  const unacknowledged = () => ackMode() && acks!.outstanding() > 0;
  /** Whether a field's echoes are still held back. */
  const active = (state: EditingState, at: number) =>
    ackMode()
      ? unacknowledged() ||
        options.composing?.() === true ||
        (state.awaiting === true && at - state.lastKeyTs < ACK_LIVENESS_MS * 2)
      : at - state.lastKeyTs < DECAY_MS;
  /** When a field was last typed into, or a key went down in one. */
  let lastTyped = Number.NEGATIVE_INFINITY;
  /** The last Enter that may have sent something. */
  let entered: { element: HTMLElement; at: number } | null = null;
  const nodes = new Map<number, EditingState>();
  let focused: EditableFocus | null = null;
  /** Nodes the page added while their additions were suppressed, with the editor: this replay never had them. */
  const unmapped = new Map<number, HTMLElement>();
  const holdBack = (node: { id: number; childNodes?: unknown[] }, editor: HTMLElement) => {
    const ids = new Set<number>();
    collectSerializedNodeIds(node, ids);
    for (const id of ids) unmapped.set(id, editor);
  };
  /** Text mutations let through to a focused editor, by node, to know none is still buffered. */
  const passedTexts = new Map<number, number>();
  /**
   * The page's copy of the editor. `asked`: it is on its way; when the page changed the editor
   * since (`again`), that one's catch-up may come from before the change, and the change is held
   * back here: once it is applied (settled), which drops what was held, another is asked for, or
   * the replay would show the editor as it was (the message just sent, left in a composer the page
   * has cleared). `unsent`: input could not be sent to the tab just then, and it is asked for again
   * by a timer, or with acks (no timer) when the next one settles.
   */
  let copy:
    | { state: "none" }
    | { state: "asked"; again: boolean }
    | { state: "unsent"; timer: ReturnType<typeof setTimeout> | null } = { state: "none" };
  /** Tries by the timer since the two were last in step. */
  let retries = 0;
  /** Each editor's text when Enter was last pressed in it, and when. */
  const sentTexts = new WeakMap<Element, { text: string; at: number }>();
  /** Ack mode: Enter pressed in a field, and the newest iseq sent before it. */
  let sentAck: { element: HTMLElement; nodeId: number; after: number } | null = null;
  /**
   * Ack mode: the editor Enter last sent from, or whose final ack last matched, and its text then.
   * Acks close the editing window soon after typing stops, but a page may clear its composer much
   * later (after Enter, or a send button), with no input to answer: that clear is looked for in
   * every change to the editor, held back or not. Equal text is not equal nodes: this replay's
   * editor may hold the text in nodes of its own, which the page's clear would not remove.
   */
  let lastEnter: { element: HTMLElement; text: string } | null = null;

  /** The copy that is wanted has another text, and not only other nodes. */
  let isTextOther = false;
  const requestReconcile = (isOther = false) => {
    isTextOther ||= isOther;
    if (copy.state === "asked") {
      copy.again = true;
      return;
    }
    if (copy.state === "unsent" && copy.timer !== null) return;
    if (options.onContenteditableReconcile?.(isTextOther) !== false) {
      isTextOther = false;
      copy = { state: "asked", again: false };
      return;
    }
    if (ackMode()) {
      copy = { state: "unsent", timer: null };
      return;
    }
    copy = { state: "none" };
    if (retries >= RECONCILE_RETRIES) return;
    retries += 1;
    const timer = schedule(() => {
      copy = { state: "none" };
      requestReconcile();
    }, RECONCILE_RETRY_MS);
    copy = { state: "unsent", timer };
  };
  /** The replay's editor is the page's again, or gone. */
  const forgetCopy = () => {
    if (copy.state === "unsent" && copy.timer !== null) cancel(copy.timer);
    copy = { state: "none" };
    retries = 0;
  };

  const clearState = (nodeId: number) => {
    const state = nodes.get(nodeId);
    if (state?.timer !== null && state?.timer !== undefined) cancel(state.timer);
    nodes.delete(nodeId);
  };

  const reconcile = (nodeId: number) => {
    const state = nodes.get(nodeId);
    if (state === undefined) return;
    if (!isValueEchoField(state.element)) {
      // Leaving the editor mid-burst: its last echoes are still on the way. With acks, its final
      // ack says when they are all here.
      if (ackMode()) {
        if (active(state, now())) {
          if (state.timer === null) armDecay(nodeId, state);
          return;
        }
      }
      const remaining = ackMode() ? 0 : state.lastKeyTs + DECAY_MS - now();
      if (remaining > 0) {
        if (state.timer !== null) cancel(state.timer);
        state.timer = schedule(() => reconcile(nodeId), remaining);
        return;
      }
      state.timer = null;
      const suppressed = state.suppressed;
      clearState(nodeId);
      if (suppressed !== undefined && diverged(state.element, suppressed, nodeFor))
        requestReconcile();
      return;
    }
    if (
      isValueEchoField(state.element) &&
      state.pendingServerValue !== undefined &&
      state.element.value !== state.pendingServerValue
    ) {
      const preserveSelection = state.element.value.length === state.pendingServerValue.length;
      const selectionStart = preserveSelection ? state.element.selectionStart : null;
      const selectionEnd = preserveSelection ? state.element.selectionEnd : null;
      const selectionDirection = preserveSelection ? state.element.selectionDirection : null;
      state.element.value = state.pendingServerValue;
      if (selectionStart !== null && selectionEnd !== null) {
        try {
          state.element.setSelectionRange(
            selectionStart,
            selectionEnd,
            selectionDirection ?? "none",
          );
        } catch {
          // Inputs such as number fields do not expose a selection range.
        }
      }
    }
    clearState(nodeId);
  };

  const armDecay = (nodeId: number, state: EditingState) => {
    if (ackMode()) {
      // Only a ceiling: the final ack closes the window. Re-armed whole, never for less.
      if (state.timer !== null) return;
      state.timer = schedule(() => {
        state.timer = null;
        const current = nodes.get(nodeId);
        if (current !== state) return;
        // Nothing is written into a field while an IME composes in it.
        if (
          now() - current.lastKeyTs < ACK_LIVENESS_MS ||
          unacknowledged() ||
          options.composing?.() === true
        ) {
          armDecay(nodeId, current);
          return;
        }
        current.awaiting = false;
        options.onWindowClosed?.({ nodeId, ms: now() - current.lastKeyTs, how: "liveness" });
        reconcile(nodeId);
      }, ACK_LIVENESS_MS);
      return;
    }
    if (state.timer !== null) cancel(state.timer);
    const remaining = Math.max(0, DECAY_MS - (now() - state.lastKeyTs));
    state.timer = schedule(() => {
      const current = nodes.get(nodeId);
      if (current !== state) return;
      if (now() - current.lastKeyTs < DECAY_MS) {
        armDecay(nodeId, current);
        return;
      }
      options.onWindowClosed?.({ nodeId, ms: now() - current.lastKeyTs, how: "decay" });
      reconcile(nodeId);
    }, remaining);
  };

  const filter = ((event: eventWithTime, ctx: PipelineCtx): eventWithTime | null => {
    if (event.type !== EventType.IncrementalSnapshot) return event;
    const data = event.data;
    if (
      data.source === IncrementalSource.MouseInteraction &&
      MOUSE_INTERACTION_FOCUS_EVENTS.has(data.type)
    ) {
      // Focus is local interaction state: trusted click/Tab already performed this transition in
      // the mirror before the authoritative recording echoes it back. Replaying delayed focus/blur
      // can redirect native keystrokes into an old field or leave the document body focused.
      return null;
    }
    if (data.source === IncrementalSource.Mutation) {
      if (options.onMutation !== undefined)
        options.onMutation([
          ...data.removes.map((mutation) => mutation.id),
          ...data.removes.map((mutation) => mutation.parentId),
          ...data.adds.map((mutation) => mutation.parentId),
          ...data.texts.map((mutation) => mutation.id),
          ...data.attributes.map((mutation) => mutation.id),
        ]);
      // The page removed an editing host itself (a chat composer mounted anew after sending), or put it
      // in another place, with what is around it (a composer that gets wider with its second line):
      // that is not an echo of typing. Kept here, the old editor would keep focus and take keys
      // the page has nowhere to put, so its removal, and anything it adds in its place, show.
      for (const id of [
        ...data.removes.map((mutation) => mutation.id),
        ...data.adds.map((mutation) => mutation.node.id),
      ])
        if (nodes.get(id)?.subtreeNodeIds !== undefined) clearState(id);
      if (ackMode() && lastEnter !== null) {
        if (lastEnter.element.isConnected === false) lastEnter = null;
        else if (clearsSentText(lastEnter, data, nodeFor)) {
          lastEnter = null;
          requestReconcile(true);
        }
      }
      // Suppression lasts only the echo window after local typing, focus or not: past it, the
      // page's own changes to the editor must show.
      const held: EditingState[] = [];
      for (const [nodeId, state] of nodes) {
        if (state.element.isConnected === false) {
          clearState(nodeId);
          continue;
        }
        if (state.subtreeNodeIds === undefined) continue;
        const ids = state.subtreeNodeIds;
        for (const mutation of data.adds)
          if (ids.has(mutation.parentId)) collectSerializedNodeIds(mutation.node, ids);
        if (active(state, ctx.nowMs)) held.push(state);
      }

      const owner = (id: number) => held.find((state) => state.subtreeNodeIds!.has(id));
      const record = (state: EditingState): SuppressedEdits =>
        (state.suppressed ??= noSuppressedEdits());
      /** The text each held-back editor's share of this batch took away and put in. */
      const changed = new Map<EditingState, { removed: string; added: string }>();
      const change = (state: EditingState, removed: string, added: string) => {
        const entry = changed.get(state) ?? { removed: "", added: "" };
        entry.removed += removed;
        entry.added += added;
        changed.set(state, entry);
      };
      let adds = data.adds.filter((mutation) => {
        const state = owner(mutation.parentId) ?? owner(mutation.node.id);
        if (state === undefined) return true;
        collectSerializedNodeIds(mutation.node, state.subtreeNodeIds!);
        holdBack(mutation.node, state.element);
        recordAddedTexts(record(state), mutation.node, mutation.parentId);
        change(state, "", serializedText(mutation.node));
        return false;
      });
      // Adds can introduce ids referenced by another record in the same rrweb mutation batch.
      let texts = data.texts.filter((mutation) => {
        const state = owner(mutation.id);
        if (state === undefined) return true;
        const edits = record(state);
        change(
          state,
          edits.texts.get(mutation.id) ?? nodeFor(mutation.id)?.textContent ?? "",
          mutation.value ?? "",
        );
        edits.texts.set(mutation.id, mutation.value ?? "");
        return false;
      });
      // An attribute changes neither the editor's text nor its caret, so the page's own pass on
      // nodes this replay has: a placeholder class (`is-empty`) the page takes off once there is
      // text. Held back and then dropped with the rest, it stayed, and the placeholder showed
      // over the typed text until something rebuilt the editor. One on a node whose addition was
      // held back has nowhere to go here and is dropped as before.
      const attributes = data.attributes.filter(
        (mutation) =>
          owner(mutation.id) === undefined ||
          (!unmapped.has(mutation.id) && nodeFor(mutation.id) !== null),
      );
      let removes = data.removes.filter((mutation) => {
        const state = owner(mutation.id) ?? owner(mutation.parentId);
        if (state === undefined) return true;
        const edits = record(state);
        const known = edits.texts.get(mutation.id);
        const text = known ?? nodeFor(mutation.id)?.textContent ?? "";
        change(state, text || subtreeText(edits, mutation.id), "");
        forgetSubtree(edits, mutation.id);
        edits.removed.push({ id: mutation.id, text });
        return false;
      });
      // The page took away the text Enter sent: it sent it and cleared the editor. Typing goes
      // on, so waiting for it to settle would show the sent text for as long as it does.
      // With acks, Enter's text counts until the next Enter, not for SENT_CLEAR_MS: a page may
      // clear its composer well after its last ack.
      for (const [state, { removed, added }] of changed) {
        const sent = sentTexts.get(state.element);
        if (sent === undefined || (!ackMode() && now() - sent.at > SENT_CLEAR_MS)) continue;
        const text = compact(sent.text);
        if (text === "" || !compact(removed).includes(text) || compact(added).includes(text))
          continue;
        sentTexts.delete(state.element);
        if (sentAck?.element === state.element) sentAck = null;
        if (lastEnter?.element === state.element) lastEnter = null;
        requestReconcile(true);
      }
      // A change held back now is not in a catch-up that may already be on its way.
      if (copy.state === "asked" && changed.size > 0) copy.again = true;

      // What passes and names a node this replay never got cannot be applied here. Nor is the rest of that
      // change in the editor, which would show a text twice until the page's copy comes.
      const named = () => [
        ...[...texts, ...attributes].map(({ id }) => id),
        ...removes.flatMap(({ id, parentId }) => [id, parentId]),
        ...adds.flatMap(({ parentId, nextId }) => [parentId, nextId]),
      ];
      const editors =
        unmapped.size > 0 ? [...new Set(named().flatMap((id) => unmapped.get(id!) ?? []))] : [];
      if (editors.length > 0) {
        requestReconcile();
        const editorOf = (id: number) =>
          unmapped.get(id) ?? editors.find((editor) => editor.contains(nodeFor(id)));
        for (const { parentId, node } of adds) {
          const editor = editorOf(parentId);
          if (editor) holdBack(node, editor);
        }
        texts = texts.filter(({ id }) => !editorOf(id));
        removes = removes.filter(({ parentId }) => !editorOf(parentId));
        adds = adds.filter(({ parentId }) => !editorOf(parentId));
      }

      const focusedEditor =
        focused !== null && isContenteditableEchoField(focused.element) ? focused.element : null;
      // Setting a text node's data, even to what it already holds, moves a caret inside it to
      // the start. An echo that arrives after its window changes nothing but that.
      const unchanged = (mutation: { id: number; value: string | null }) => {
        if (focusedEditor === null) return false;
        const node = nodeFor(mutation.id);
        if (node === null || !focusedEditor.contains(node)) return false;
        const at = passedTexts.get(mutation.id);
        // An earlier change still waiting in the replay buffer would make this one necessary. With
        // acks, it is remembered until a settled ack shows the replay caught up.
        if (at !== undefined && (ackMode() || ctx.nowMs - at < PASSED_TEXT_MEMORY_MS)) return false;
        if (node.textContent === (mutation.value ?? "")) return true;
        passedTexts.set(mutation.id, ctx.nowMs);
        if (passedTexts.size > 256) passedTexts.delete(passedTexts.keys().next().value!);
        return false;
      };
      const applied = texts.filter((mutation) => !unchanged(mutation));
      if (
        applied.length === data.texts.length &&
        attributes.length === data.attributes.length &&
        removes.length === data.removes.length &&
        adds.length === data.adds.length
      ) {
        return event;
      }
      if (
        applied.length === 0 &&
        attributes.length === 0 &&
        removes.length === 0 &&
        adds.length === 0
      ) {
        return null;
      }
      return {
        ...event,
        data: { ...data, texts: applied, attributes, removes, adds },
      } as eventWithTime;
    }
    if (data.source !== IncrementalSource.Input || data.isChecked) return event;
    if (options.ownsValue?.(data.id, data.text) === true) return null;
    const state = nodes.get(data.id);
    if (state === undefined || !isValueEchoField(state.element)) return event;
    if (active(state, ctx.nowMs)) {
      state.pendingServerValue = data.text;
      return null;
    }
    clearState(data.id);
    return event;
  }) as EchoFilter;

  filter.setFocused = (focus) => {
    if (focused?.nodeId === focus?.nodeId && focused?.element === focus?.element) return;
    if (focused !== null) reconcile(focused.nodeId);
    focused = focus;
  };

  filter.input = (focus) => {
    filter.setFocused(focus);
    if (focus.nodeId < 0 || !isEchoField(focus.element)) return;
    const field = focus.element;
    const timestamp = now();
    lastTyped = timestamp;
    const state = nodes.get(focus.nodeId) ?? {
      element: field,
      lastKeyTs: timestamp,
      timer: null,
    };
    state.element = field;
    state.lastKeyTs = timestamp;
    if (ackMode()) {
      state.awaiting = true;
      state.watermark = acks!.lastStamped();
    }
    if (isContenteditableEchoField(field)) {
      state.pendingServerValue = undefined;
      state.subtreeNodeIds ??= new Set<number>();
      state.subtreeNodeIds.add(focus.nodeId);
      for (const id of focused?.subtreeNodeIds ?? []) state.subtreeNodeIds.add(id);
      for (const id of focus.subtreeNodeIds ?? []) state.subtreeNodeIds.add(id);
    } else {
      state.subtreeNodeIds = undefined;
    }
    nodes.set(focus.nodeId, state);
    armDecay(focus.nodeId, state);
  };

  filter.sent = (focus) => {
    filter.setFocused(focus);
    lastTyped = now();
    // Enter is not an acknowledgement of earlier edits. Keep local text protected
    // until the ordinary reconciliation window; a delayed echo may be a prefix.
    // What it may have sent is remembered, to know the page's clearing of it when it comes.
    const { element, nodeId } = focus;
    entered = { element, at: lastTyped };
    const text = element.textContent ?? "";
    sentTexts.set(element, { text, at: now() });
    if (!ackMode()) return;
    sentAck = { element, nodeId, after: acks!.lastStamped() };
    lastEnter = { element, text };
  };

  filter.getFocused = () => focused;
  filter.typingWithin = (ms) => {
    const at = now();
    // Unacknowledged input is still typing, up to the liveness ceiling: a replay that lags (a busy
    // viewer) must not hold an editor's catch-up off for good.
    if (ackMode() && (acks?.outstanding() ?? 0) > 0)
      for (const state of nodes.values()) if (at - state.lastKeyTs < ACK_LIVENESS_MS) return true;
    // What went with Enter is not being typed any more once it is gone from the field here.
    const gone = entered !== null && localFieldText(entered.element).trim() === "";
    const isRecent = (typed: number) => at - typed < ms && !(gone && typed <= entered!.at);
    for (const state of nodes.values()) if (isRecent(state.lastKeyTs)) return true;
    // An ack may have let go of the field already: the person typing still counts.
    return ackMode() && isRecent(lastTyped);
  };
  filter.settled = () => {
    for (const state of nodes.values()) state.suppressed = undefined;
    unmapped.clear();
    passedTexts.clear();
    const left = copy;
    forgetCopy();
    // Wanted but not asked for yet: the one just applied may be from before that.
    if (left.state === "unsent" && left.timer === null) copy = left;
    // The page changed again after the snapshot this one came from was asked for.
    else if (left.state === "asked" && left.again) requestReconcile();
  };
  filter.reset = () => {
    for (const nodeId of [...nodes.keys()]) clearState(nodeId);
    focused = null;
    // A rebuilt replay has every node of the page again.
    unmapped.clear();
    passedTexts.clear();
    forgetCopy();
    sentAck = null;
    lastEnter = null;
    duringComposition.length = 0;
  };

  /** Ack mode: the final ack after a field's last input settled; the replay has its effects. */
  const closeWindow = (nodeId: number, state: EditingState, settled: SettledAck) => {
    state.awaiting = false;
    options.onWindowClosed?.({ nodeId, ms: now() - state.lastKeyTs, how: "ack" });
    const edit = settled.mode === "page" ? settled.edit : undefined;
    if (edit === undefined || edit === null || edit.node !== nodeId || edit.hash === "") {
      reconcile(nodeId);
      return;
    }
    if (editHash(localFieldText(state.element)) === edit.hash) {
      // The same text: what was held back changes nothing this field shows. Nodes the page made
      // that this replay never got stay known, so a later change to them is still caught.
      // What was held back may go past the ack's stream position (the filter sees events before
      // the replay plays them): a change the page made since, such as clearing the composer, is
      // still a divergence.
      const suppressed = state.suppressed;
      clearState(nodeId);
      state.suppressed = undefined;
      passedTexts.clear();
      if (suppressed !== undefined && diverged(state.element, suppressed, nodeFor)) {
        requestReconcile();
        return;
      }
      if (isContenteditableEchoField(state.element))
        lastEnter = { element: state.element, text: state.element.textContent ?? "" };
      return;
    }
    if (isValueEchoField(state.element)) {
      reconcile(nodeId);
      return;
    }
    clearState(nodeId);
    requestReconcile(true);
  };

  /** Whether a final ack without a fence puts the filter on its timers, or a fenced one back. */
  const followAckMode = (settled: SettledAck) => {
    if (settled.fenced && timersFallback) {
      timersFallback = false;
      // Fields typed into on the timers: the next final ack closes them, the ceiling otherwise.
      for (const [nodeId, state] of nodes) {
        state.awaiting = true;
        state.watermark ??= 0;
        if (state.timer !== null) cancel(state.timer);
        state.timer = null;
        armDecay(nodeId, state);
      }
    } else if (!settled.fenced && settled.final && !timersFallback) {
      timersFallback = true;
      for (const [nodeId, state] of nodes) {
        state.awaiting = false;
        if (state.timer !== null) cancel(state.timer);
        state.timer = null;
        armDecay(nodeId, state);
      }
    }
  };

  const onSettled = (settled: SettledAck) => {
    if (acks?.enabled() !== true) return;
    // Nothing is written into an editor while an IME composes in it: kept until it ends.
    if (options.composing?.() === true) {
      duringComposition.push(settled);
      if (duringComposition.length > MAX_ACKS_DURING_COMPOSITION) duringComposition.shift();
      return;
    }
    followAckMode(settled);
    if (!ackMode()) return;
    if (copy.state === "unsent" && copy.timer === null) requestReconcile();
    // Enter sent the field, and the page has emptied it while this replay still shows text.
    if (sentAck !== null && settled.iseq > sentAck.after) {
      const sent = sentAck;
      const edit = settled.mode === "page" ? settled.edit : undefined;
      if (
        edit !== undefined &&
        edit !== null &&
        edit.node === sent.nodeId &&
        edit.len === 0 &&
        sent.element.isConnected !== false &&
        normalizeEditableText(localFieldText(sent.element)).trim() !== ""
      ) {
        sentAck = null;
        if (lastEnter?.element === sent.element) lastEnter = null;
        requestReconcile(true);
      } else if (settled.final) sentAck = null;
    }
    if (!settled.final || (acks?.outstanding() ?? 0) > 0) return;
    for (const [nodeId, state] of [...nodes]) {
      if (state.awaiting !== true || settled.iseq < (state.watermark ?? 0)) continue;
      closeWindow(nodeId, state, settled);
    }
  };
  acks?.subscribe(onSettled);
  filter.compositionEnded = () => {
    for (const settled of duringComposition.splice(0)) onSettled(settled);
  };

  filter.restoreHook = {
    capture() {
      if (focused === null) return null;
      const state = nodes.get(focused.nodeId);
      if (
        state === undefined ||
        !isValueEchoField(focused.element) ||
        !isValueEchoField(state.element)
      ) {
        return null;
      }
      return {
        nodeId: focused.nodeId,
        value: state.element.value,
        lastKeyTs: state.lastKeyTs,
        pendingServerValue: state.pendingServerValue,
        selectionStart: state.element.selectionStart,
        selectionEnd: state.element.selectionEnd,
        selectionDirection: state.element.selectionDirection,
      };
    },
    restore(iframe, snapshot) {
      const root = iframe.contentDocument;
      const active = root === null ? null : deepActiveElement(root);
      if (active === null || !isValueEchoField(active)) return;
      active.value = snapshot.value;
      if (snapshot.selectionStart !== null && snapshot.selectionEnd !== null) {
        try {
          active.setSelectionRange(
            snapshot.selectionStart,
            snapshot.selectionEnd,
            snapshot.selectionDirection ?? "none",
          );
        } catch {
          // Inputs such as number fields do not expose a selection range.
        }
      }
      const state: EditingState = {
        element: active,
        lastKeyTs: snapshot.lastKeyTs,
        pendingServerValue: snapshot.pendingServerValue,
        timer: null,
      };
      nodes.set(snapshot.nodeId, state);
      focused = { element: active, nodeId: snapshot.nodeId };
      armDecay(snapshot.nodeId, state);
    },
  };

  return filter;
}
