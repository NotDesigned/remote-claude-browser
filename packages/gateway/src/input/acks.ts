/**
 * Input acknowledgements (`input-ack`) for the driving viewer.
 *
 * The viewer numbers its input per tab (`iseq`). Once the relay has dispatched some, a fence goes
 * to the page in the same queue: the page answers it after those inputs' effects reached its
 * recorder, in the ordered stream, with what its focused field now holds (agent/src/fence.ts).
 * TabHub notes the stream position it had reached, and the viewer gets one cumulative ack: every
 * input up to `iseq` was handled, its effects are in the stream up to `seq` of `epoch`, and this
 * is the field's length, hash and selection. The viewer acts on it once its replay has applied
 * that far, so it decides on sequence numbers and the page's own hash instead of timers.
 *
 * A burst of input gets one fence, the quiet fence (`final`), 60 ms after its last input. Only
 * input that keeps coming gets more: one 2 s after the first input not yet fenced, or after 64 of
 * them. Each fence costs a round trip through the page, which holds the tab's input queue and
 * reads the focused field; one per keystroke would cost that for every key. Enter gets one at once,
 * however much is typed on: whether it sent the text or broke its line decides what the viewer shows
 * of that. An agent from before fences (it answers "unknown command: fence") and a fence that does
 * not come back in time give `mode: "dispatch"` acks: the inputs were dispatched, nothing more is
 * known. The quiet fence's ack is final either way, so the viewer stops waiting for one.
 *
 * A page's numbers go on across its connections. What came in on one is dispatched also when that
 * connection is gone by then, so its last number says all a page needs when it comes back: `hello`
 * names it (greet), the page sends only what came after it, and hears at the end of the queue what
 * became of the rest. Typing that was not given to the page (lost) is said with every
 * acknowledgement after, so a page hears of it whichever connection it has. A page that starts its
 * numbers again on each connection (a viewer from before this) sends no `input` cursors, and nothing
 * is kept for it.
 *
 * Only input that carries `iseq` is tracked: an older viewer sends none, and gets no fences. Only
 * input that can change a field (isAckedInput) is fenced: a hover, drag, wheel or scroll that
 * carries `iseq` is folded into the next ack, and neither fences nor delays a final ack.
 *
 * Input refused before it reached the relay (a viewer that no longer drives, a tab that is gone
 * or blocked) is refused in the relay's queue (refuse), so an ack never covers input still queued.
 * A viewer that does not hold the tab's acks, or input to a tab that there is not (any more), gets
 * its own final dispatch ack, and no fence: nothing is kept for a tab but one of the session's.
 *
 * A page that stands still (it waits for the answer to a dialog) answers no fence. Its input is
 * refused at once, and the final ack, with what the field holds, follows when the page goes on.
 */
import {
  Mod,
  UNKNOWN_FENCE_ERROR,
  isAckedInput,
  isIseq,
  isTyping,
  type CmdRes,
  type EditState,
  type InputAckMsg,
  type ResumeCursor,
  type TabId,
} from "@mirror/protocol";
import { withDeadline } from "../deadline";
import type { FenceResult } from "../hub/fences";
import type { InputMsg, InputOutcome } from "./relay";

/** A fence after this long since the first input it would cover, while input keeps coming. */
export const FENCE_AFTER_MS = 2_000;
/** A fence after this many inputs, while input keeps coming. */
export const FENCE_AFTER_INPUTS = 64;
/** The quiet fence follows the last input of a burst by this much. */
export const QUIET_FENCE_MS = 60;
/** How long the page has to answer a fence, and the stream to carry the answer. */
export const FENCE_TIMEOUT_MS = 1_000;

export interface AckHub {
  readonly docId: number;
  whenFenced(n: number, timeoutMs: number): Promise<FenceResult | "timeout">;
}

export interface AckSchedulerDeps {
  /** Sends `{cmd:"fence", n}` to the tab's page. */
  fence(tab: string, n: number): Promise<CmdRes>;
  hubFor(tab: string): AckHub | undefined;
  /** To one viewer only; nothing happens when it has left. */
  sendTo(viewerId: string, down: InputAckMsg): void;
  /** The tab's page waits for the answer to a dialog. */
  standsStill?(tab: string): boolean;
  /** The relay's tab queue (InputRelay.enqueue). */
  enqueue(tab: string, task: () => Promise<void>): void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** How long each fence took, from sending it to its place in the stream (diagnostics). */
  onFenceTime?(ms: number): void;
}

interface TabState {
  viewerId: string;
  /** The highest iseq dispatched (or refused). */
  maxIseq: number;
  /** The highest iseq of input that is fenced (isAckedInput): a final ack must cover it. */
  maxEdit: number;
  lastAcked: number;
  /** Whether the last ack sent was final for lastAcked. */
  lastFinal: boolean;
  unfenced: number;
  firstUnfencedAt: number | null;
  quietTimer: unknown;
  agent: "unknown" | "fence" | "legacy";
  /** The page document `agent` was learned from. */
  agentDoc: number | undefined;
  /** Bumped on reset: fences of before then answer nothing. */
  generation: number;
}

export interface AckScheduler {
  /**
   * A viewer connected. `page` is the page it is, over its connections, and `cursors` say from which
   * number its input to a tab is not acknowledged. The answer is `hello.taken`; undefined when this
   * is the page's first connection here.
   */
  greet(
    viewerId: string,
    page: string | undefined,
    cursors: readonly ResumeCursor[],
  ): Record<TabId, number> | undefined;
  /** Input came in from the viewer; false when it was taken before, and is not to be done again. */
  take(viewerId: string, msg: InputMsg): boolean;
  /** What the page's focused field holds now (null: none has focus); undefined when it won't say. */
  focusedField(tab: string): Promise<EditState | null | undefined>;
  /** Relay hook: an input's dispatch settled. */
  noteDispatched(viewerId: string, msg: InputMsg, outcome: InputOutcome): void;
  /**
   * Input refused before it reached the relay: it is noted in the tab's queue, after the input
   * queued before it.
   */
  refuse(viewerId: string, msg: InputMsg): void;
  /** The tab's page goes on after it stood still: what its field holds is acknowledged. */
  resume(tab: string): void;
  /** Relay hook: the tab's queued input was discarded. */
  reset(tab: string): void;
  /** Relay hook: the tab is gone; nothing more is fenced or kept for it. */
  forget(tab: string): void;
  /** Fences sent since start (diagnostics). */
  fenceCount(): number;
}

export function createAckScheduler(deps: AckSchedulerDeps): AckScheduler {
  const now = deps.now ?? Date.now;
  const setTimer =
    deps.setTimer ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return timer;
    });
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as never));
  const tabs = new Map<string, TabState>();
  const nextFence = new Map<string, number>();
  /** The newest refused input of viewers that hold no ack state for the tab, by viewer and tab. */
  const strays = new Map<string, number>();
  /**
   * The page whose input goes to the session, and its connection. One page has a session at a time; a
   * page that has lost it does not come back.
   */
  let page:
    | {
        key: string;
        viewerId: string;
        /** The last number taken from it, per tab. */
        taken: Map<string, number>;
        /** What was taken from it, on whichever connection. */
        inputs: WeakSet<InputMsg>;
        /** The newest number of its typing that was not given to the tab's page. */
        lost: Map<string, number>;
      }
    | undefined;
  let fences = 0;

  const fenceNumber = (tab: string) => {
    const n = (nextFence.get(tab) ?? 0) + 1;
    nextFence.set(tab, n);
    return n;
  };

  /** The page's answer to a fence; one that fails or comes too late is not ok. */
  const askFence = (tab: string, n: number): Promise<CmdRes> =>
    withDeadline(deps.fence(tab, n), FENCE_TIMEOUT_MS, "fence timed out").catch(() => ({
      reqId: 0,
      ok: false,
    }));

  /** The page's agent can fence, as far as this document is known. */
  const agentFor = (tab: string, state: TabState) => {
    const docId = deps.hubFor(tab)?.docId;
    if (docId !== state.agentDoc) {
      state.agentDoc = docId;
      state.agent = "unknown";
    }
    return state.agent;
  };

  const lostFor = (viewerId: string, tab: string): { lost?: number } => {
    const lost = page?.viewerId === viewerId ? page.lost.get(tab) : undefined;
    return lost === undefined ? {} : { lost };
  };

  const send = (
    tab: string,
    state: TabState,
    covered: number,
    page: FenceResult | null,
    final: boolean,
  ) => {
    // Cumulative: never back, and the same iseq again only as its final ack.
    if (covered < state.lastAcked) return;
    if (covered === state.lastAcked && (!final || state.lastFinal)) return;
    const ack: InputAckMsg = {
      t: "input-ack",
      tab,
      iseq: covered,
      ...(page === null
        ? { mode: "dispatch" }
        : { mode: "page", epoch: page.epoch, seq: page.seq, edit: page.edit }),
      ...(final ? { final: true as const } : {}),
      ...lostFor(state.viewerId, tab),
    };
    state.lastAcked = covered;
    state.lastFinal = final;
    deps.sendTo(state.viewerId, ack);
  };

  /** A quiet fence's ack is final when no fenced input came after what it covers. */
  const finalFor = (state: TabState, covered: number, final: boolean) =>
    final && state.maxEdit <= covered && state.unfenced === 0;

  /** A fence, in the relay's queue: it is sent after every input queued before it. */
  const enqueueFence = (tab: string, state: TabState, final: boolean) => {
    state.unfenced = 0;
    state.firstUnfencedAt = null;
    const generation = state.generation;
    deps.enqueue(tab, async () => {
      // What it covers is what was dispatched before it.
      const covered = state.maxIseq;
      const stale = () => tabs.get(tab) !== state || state.generation !== generation;
      if (stale()) return;
      if (deps.standsStill?.(tab)) return send(tab, state, covered, null, false);
      const dispatched = () => send(tab, state, covered, null, finalFor(state, covered, final));
      if (agentFor(tab, state) === "legacy") return dispatched();
      const n = fenceNumber(tab);
      const started = now();
      fences += 1;
      const reply = await askFence(tab, n);
      if (!reply.ok) {
        if (reply.err === UNKNOWN_FENCE_ERROR) state.agent = "legacy";
        if (!stale()) dispatched();
        return;
      }
      state.agent = "fence";
      // The page has answered; its place in the stream follows without holding up input.
      const hub = deps.hubFor(tab);
      if (hub === undefined) return dispatched();
      void hub.whenFenced(n, FENCE_TIMEOUT_MS).then((fence) => {
        if (stale()) return;
        if (fence === "timeout") return dispatched();
        deps.onFenceTime?.(now() - started);
        send(tab, state, covered, fence, finalFor(state, covered, final));
      });
    });
  };

  const armQuiet = (tab: string, state: TabState) => {
    if (state.quietTimer !== null) clearTimer(state.quietTimer);
    state.quietTimer = setTimer(() => {
      state.quietTimer = null;
      if (tabs.get(tab) !== state) return;
      enqueueFence(tab, state, true);
    }, QUIET_FENCE_MS);
  };

  const stateFor = (tab: string, viewerId: string): TabState => {
    const existing = tabs.get(tab);
    if (existing !== undefined && existing.viewerId === viewerId) return existing;
    // Another viewer drives now: what the last one sent is acknowledged as dispatched.
    if (existing !== undefined) retire(tab, existing);
    const state: TabState = {
      viewerId,
      maxIseq: 0,
      maxEdit: 0,
      lastAcked: 0,
      lastFinal: false,
      unfenced: 0,
      firstUnfencedAt: null,
      quietTimer: null,
      agent: existing?.agent ?? "unknown",
      agentDoc: existing?.agentDoc,
      generation: 0,
    };
    tabs.set(tab, state);
    return state;
  };

  const retire = (tab: string, state: TabState) => {
    if (state.quietTimer !== null) clearTimer(state.quietTimer);
    state.quietTimer = null;
    state.generation += 1;
    send(tab, state, state.maxIseq, null, true);
    tabs.delete(tab);
  };

  /**
   * Refused input of a viewer without ack state for the tab, or input to a closed tab: one final
   * dispatch ack, soon, for all of it. Nothing is fenced for it.
   */
  const stray = (viewerId: string, tab: string, iseq: number) => {
    const key = `${viewerId}\n${tab}`;
    const newest = strays.get(key);
    strays.set(key, Math.max(newest ?? 0, iseq));
    if (newest !== undefined) return;
    setTimer(() => {
      const covered = strays.get(key)!;
      strays.delete(key);
      deps.sendTo(viewerId, {
        t: "input-ack",
        tab,
        iseq: covered,
        mode: "dispatch",
        final: true,
        ...lostFor(viewerId, tab),
      });
    }, QUIET_FENCE_MS);
  };

  /** The viewer's input up to `iseq` is through; the last of it is input to fence, or not. */
  const note = (viewerId: string, tab: string, iseq: number, fenced: boolean, ok = true) => {
    const current = tabs.get(tab);
    const own = current?.viewerId === viewerId;
    // Input to a tab there is not (any more) starts nothing for it, and refused input of a viewer
    // that does not drive must not end the driver's acks: each is answered on its own.
    if (deps.hubFor(tab) === undefined || (!ok && current !== undefined && !own))
      return stray(viewerId, tab, iseq);
    // Refused after a later input was acknowledged (it was still queued when the tab was
    // reset): nothing more to say of it.
    if (!ok && iseq <= (own ? current.lastAcked : 0)) return;
    const state = stateFor(tab, viewerId);
    if (iseq > state.maxIseq) state.maxIseq = iseq;
    // A hover, drag, wheel or scroll: covered by the next ack, never fenced for.
    if (!fenced) return;
    if (iseq > state.maxEdit) state.maxEdit = iseq;
    state.unfenced += 1;
    state.firstUnfencedAt ??= now();
    if (state.unfenced >= FENCE_AFTER_INPUTS || now() - state.firstUnfencedAt >= FENCE_AFTER_MS)
      enqueueFence(tab, state, false);
    armQuiet(tab, state);
  };

  const scheduler: AckScheduler = {
    greet(viewerId, key, cursors) {
      if (key === undefined || page?.key !== key) {
        page =
          key === undefined
            ? undefined
            : { key, viewerId, taken: new Map(), inputs: new WeakSet(), lost: new Map() };
        return undefined;
      }
      page.viewerId = viewerId;
      for (const { tab, nextSeq } of cursors) {
        const iseq = page.taken.get(tab);
        // Its acknowledgement went to the lost connection, or is still to come.
        if (iseq !== undefined && iseq >= nextSeq)
          deps.enqueue(tab, async () => note(viewerId, tab, iseq, true));
      }
      return Object.fromEntries(page.taken);
    },

    take(viewerId, msg) {
      const { tab, iseq } = msg;
      if (page?.viewerId !== viewerId || !isIseq(iseq)) return true;
      if (iseq <= (page.taken.get(tab) ?? 0)) return false;
      page.taken.set(tab, iseq);
      page.inputs.add(msg);
      return true;
    },

    async focusedField(tab) {
      const n = fenceNumber(tab);
      const hub = deps.hubFor(tab);
      if (hub === undefined || !(await askFence(tab, n)).ok) return undefined;
      const fence = await hub.whenFenced(n, FENCE_TIMEOUT_MS);
      return fence === "timeout" ? undefined : fence.edit;
    },

    noteDispatched(viewerId, msg, outcome) {
      const { tab, iseq } = msg;
      if (!isIseq(iseq)) return;
      // Typed just as the page began to stand still: the person sees that, and the field here takes
      // the page's text by itself.
      const seen = msg.epoch === undefined && deps.standsStill?.(tab) === true;
      if (outcome === "refused" && isTyping(msg) && !seen && page?.inputs.has(msg) === true)
        page.lost.set(tab, Math.max(iseq, page.lost.get(tab) ?? 0));
      note(viewerId, tab, iseq, isAckedInput(msg), outcome === "done");
      const state = tabs.get(tab);
      const maySend = msg.t === "key" && msg.kind === "down" && msg.key === "Enter";
      if (maySend && (msg.mods & Mod.Shift) === 0 && outcome === "done")
        if (state?.viewerId === viewerId) enqueueFence(tab, state, false);
    },

    refuse(viewerId, msg) {
      if (!isIseq(msg.iseq)) return;
      deps.enqueue(msg.tab, async () => scheduler.noteDispatched(viewerId, msg, "refused"));
    },

    resume(tab) {
      const state = tabs.get(tab);
      if (state === undefined) return;
      state.lastFinal = false;
      enqueueFence(tab, state, true);
    },

    reset(tab) {
      const state = tabs.get(tab);
      if (state === undefined) return;
      // What was waiting for a fence is acknowledged as dispatched; nothing more is known, and
      // nothing more comes for it.
      if (state.quietTimer !== null) clearTimer(state.quietTimer);
      state.quietTimer = null;
      state.generation += 1;
      state.unfenced = 0;
      state.firstUnfencedAt = null;
      send(tab, state, state.maxIseq, null, true);
    },

    forget(tab) {
      scheduler.reset(tab);
      tabs.delete(tab);
      nextFence.delete(tab);
    },

    fenceCount: () => fences,
  };
  return scheduler;
}
