/**
 * The person's input on its way to the page: numbered, and kept until the page acknowledges it
 * (`input-ack`).
 *
 * Every input that can change a field (keys, text, values, IME, pointer presses and releases:
 * isAckedInput) gets `iseq`, numbered per tab from 1 for as long as this page lives. It goes out at
 * once while the tab takes input. While it does not (there is no connection, or the tab's size is
 * not agreed yet) it waits here, in the same queue and order. So a lost connection is no more than
 * a slow link: `hello.taken` says how far the gateway took this page's input, and only what came
 * after it is sent again, before anything new. Nothing is done twice, and nothing left out.
 *
 * What goes out late names the document it was made on, and the gateway, which knows when the tab
 * leaves it, refuses it for another and says so (`input-ack.lost`). Given up here is only what waited
 * for a gateway that does not know this page (it was restarted, or another page had the session), for
 * a tab that is gone, or while nothing was typed for MAX_IDLE_MS. Either way the person hears of it
 * (onLost). Presses are only kept for typing's sake (the caller says which).
 *
 * The gateway answers with cumulative acks: every input up to `iseq` was handled, its effects are
 * in the page's stream up to `seq` of `epoch`, and this is what the page's focused field now holds
 * (length, hash and selection, never its text).
 *
 * An ack means nothing to this page until its replay shows that far. It is held until the mirror
 * has applied stream position `seq` of the same epoch, so whoever acts on it compares the page's
 * hash with a replay that really has the page's changes. An ack of another epoch, of a tab not in
 * view, or one the gateway could not fence (`mode: "dispatch"`), settles as dispatch only: the
 * input was handled, nothing more is known.
 */
import {
  isTyping,
  type EditState,
  type InputAckMsg,
  type InputUp,
  type ResumeCursor,
  type TabId,
} from "@mirror/protocol";

/** An acknowledgement the replay has caught up with. */
export interface SettledAck {
  tab: TabId;
  iseq: number;
  /** "dispatch": the input was handled, but what the page did with it is not known here. */
  mode: "page" | "dispatch";
  /**
   * The gateway fenced it in the page (its own mode was "page"). False when it could not (an
   * agent from before fences, a page that did not answer); a fenced ack can still settle as
   * "dispatch" here, when the replay it was for is gone.
   */
  fenced: boolean;
  /** Only for "page": what the page's focused field held (null: no field had focus). */
  edit?: EditState | null;
  /** How long ago the input `iseq` was last sent, when it is still known here. */
  rtt?: number;
  final: boolean;
}

/** What the inputlab HUD shows; see InputSequencer.count for the names. */
export interface InputLabStats {
  stamped: number;
  acks: number;
  dispatchOnlyAcks: number;
  hashMatchAtFinal: number;
  hashMismatchAtFinal: number;
  ackRttP50: number | null;
  ackRttP95: number | null;
}

export type InputLabCounter = "hashMatchAtFinal" | "hashMismatchAtFinal" | "dispatchOnlyAcks";

export interface InputSequencerOptions {
  /** Puts one input on the wire; false when there is no connection to take it. */
  send(msg: InputUp): boolean;
  now?: () => number;
  /** The tab's live replay is the page in view. */
  inView?(tab: TabId): boolean;
  /** Something typed into the tab never reached the page; false once what was typed since did. */
  onLost?(tab: TabId, lost: boolean): void;
}

/** One input as it is given to the queue. */
export interface NewInput {
  msg: InputUp;
  /** The tab takes input now. */
  now: boolean;
  /** The document it was made on. */
  epoch: number | undefined;
  /** It may wait, and be sent again. */
  keep: boolean;
}

export interface InputSequencer {
  /** Numbers one input and sends it, or keeps it until the tab takes input. False: it did neither. */
  push(input: NewInput): boolean;
  /** The tab takes input: what waited goes out. */
  flush(tab: TabId): void;
  /** What the next connection has the gateway acknowledge again: each tab's first input that is not. */
  cursors(): ResumeCursor[];
  /** The gateway greets, and says how far it took this page's input (`hello.taken`). */
  resume(taken: Readonly<Record<TabId, number>> | undefined): void;
  /** Something typed has nowhere to go: the tab's page is not in view, or is going. */
  lose(tab: TabId): void;
  /**
   * The tabs there are, and the one in view. What waited for one that is gone is given up, and that
   * is said of the one in view; so is what was said of a gone one before a restarted gateway, which
   * opens its pages as new tabs, listed them.
   */
  keepTabs(open: readonly TabId[], shown: TabId): void;
  /** The newest number given to the tab's input, 0 before any. */
  lastStamped(tab: TabId): number;
  /** Inputs of the tab not acknowledged yet, sent or waiting. */
  outstanding(tab: TabId): number;
  /** Those, oldest first. */
  onItsWay(tab: TabId): readonly InputUp[];
  /** The tab's newest press or release is not settled: the page's focus may still move for it. */
  pressOutstanding(tab: TabId): boolean;
  /** Feed every `input-ack`. */
  onAck(ack: InputAckMsg): void;
  /** The mirror has applied the tab's stream up to `nextSeq - 1` of `epoch`. */
  applied(tab: TabId, epoch: number, nextSeq: number): void;
  subscribe(listener: (settled: SettledAck) => void): () => void;
  count(counter: InputLabCounter): void;
  stats(): InputLabStats;
}

/** One input until it is acknowledged. */
interface Kept {
  msg: InputUp & { iseq: number };
  epoch: number | undefined;
  keep: boolean;
  madeAt: number;
  /** Undefined while it waits to be sent. */
  sentAt: number | undefined;
}

interface TabInput {
  stamped: number;
  settled: number;
  kept: Kept[];
  /** The newest one settled: a final ack for it again says how long since that input. */
  newest: Kept | undefined;
  /** The newest number the gateway said the page was not given. */
  refused: number;
  /** The person was told that something typed is lost, when this was the newest number. */
  lostAt: number | undefined;
}

/**
 * Someone who has not typed for this long has moved on. The gateway closes a page nobody watches
 * after as long by default (MIRROR_IDLE_GRACE_MS), so it seldom comes to this. How much waits has no
 * other bound: it is what one person types.
 */
export const MAX_IDLE_MS = 30 * 60_000;
/** Acks held for a tab whose replay is not live are given up as dispatch only past this many. */
const MAX_HELD = 64;
const RTT_SAMPLES = 256;

/**
 * An input as it goes out late: for the document it was made on only. A press is a mouse's then,
 * never a finger's: a page takes taps that come at once for a double tap, and makes a tap's click
 * only after what was typed behind it.
 */
const late = <Message extends InputUp>(msg: Message, epoch: number | undefined): Message =>
  msg.t === "ptr" ? { ...msg, pointerType: undefined } : { ...msg, epoch };

export function createInputSequencer(options: InputSequencerOptions): InputSequencer {
  const now = options.now ?? (() => performance.now());
  const tabs = new Map<TabId, TabInput>();
  /** No list of the tabs has come since the gateway greeted. */
  let greeted = false;
  /** Per tab: acks waiting for the replay, in the order they came. */
  const held = new Map<TabId, InputAckMsg[]>();
  const applied = new Map<TabId, { epoch: number; nextSeq: number }>();
  const listeners = new Set<(settled: SettledAck) => void>();
  const rttSamples: number[] = [];
  const counters = {
    stamped: 0,
    acks: 0,
    dispatchOnlyAcks: 0,
    hashMatchAtFinal: 0,
    hashMismatchAtFinal: 0,
  };

  const tabState = (tab: TabId) => {
    let state = tabs.get(tab);
    if (state === undefined) {
      state = {
        stamped: 0,
        settled: 0,
        kept: [],
        newest: undefined,
        refused: 0,
        lostAt: undefined,
      };
      tabs.set(tab, state);
    }
    return state;
  };
  const notify = (settled: SettledAck) => {
    for (const listener of [...listeners]) listener(settled);
  };

  const lose = (tab: TabId) => {
    tabState(tab).lostAt = tabState(tab).stamped;
    options.onLost?.(tab, true);
  };
  const found = (tab: TabId) => {
    tabState(tab).lostAt = undefined;
    options.onLost?.(tab, false);
  };

  const settle = (ack: InputAckMsg, page: boolean) => {
    const state = tabState(ack.tab);
    if (ack.iseq < state.settled) return;
    const rest = state.kept.findIndex(({ msg }) => msg.iseq > ack.iseq);
    const done = state.kept.splice(0, rest < 0 ? state.kept.length : rest);
    state.newest = done.at(-1) ?? state.newest;
    const sent = state.newest?.msg.iseq === ack.iseq ? state.newest.sentAt : undefined;
    const sample = sent === undefined ? undefined : Math.max(0, now() - sent);
    // A final ack repeating an iseq already settled is no round trip: it waited for quiet.
    if (sample !== undefined && ack.iseq > state.settled) {
      rttSamples.push(sample);
      if (rttSamples.length > RTT_SAMPLES) rttSamples.shift();
    }
    state.settled = ack.iseq;
    if (!page) counters.dispatchOnlyAcks += 1;
    else if (state.lostAt !== undefined && ack.iseq > state.lostAt) found(ack.tab);
    if (ack.lost !== undefined && ack.lost > state.refused) {
      state.refused = ack.lost;
      lose(ack.tab);
    }
    notify({
      tab: ack.tab,
      iseq: ack.iseq,
      mode: page ? "page" : "dispatch",
      fenced: ack.mode === "page",
      ...(page && ack.mode === "page" ? { edit: ack.edit } : {}),
      final: ack.final === true,
      ...(sample === undefined ? {} : { rtt: sample }),
    });
  };

  /** Settles, in the order they came, the acks whose place in the stream the replay has reached. */
  const drain = (tab: TabId) => {
    const queue = held.get(tab) ?? [];
    for (let ack = queue[0]; ack !== undefined; ack = queue[0]) {
      const shown = applied.get(tab);
      // Of another document, or none shown, the page's report is about something not on screen.
      const until = ack.mode === "page" && shown?.epoch === ack.epoch ? ack.seq : undefined;
      const reached = until !== undefined && shown !== undefined && shown.nextSeq > until;
      // Later acks are further on in the stream: they wait too, but not forever.
      if (until !== undefined && !reached && queue.length <= MAX_HELD) return;
      queue.shift();
      settle(ack, reached && options.inView?.(tab) !== false);
    }
  };

  /** Keeps what `stays` says, and gives the rest up: true when the person would miss some of it. */
  const sift = (tab: TabId, state: TabInput, stays: (input: Kept) => boolean): boolean => {
    const gone = state.kept.filter((input) => !stays(input));
    if (gone.length === 0) return false;
    state.kept = state.kept.filter(stays);
    // With nothing left to be acknowledged, whoever waits for that must hear it here.
    if (state.kept.length === 0)
      notify({ tab, iseq: state.stamped, mode: "dispatch", fenced: true, final: true });
    return gone.some(
      ({ msg, keep }) => isTyping(msg) || (keep && msg.t === "ptr" && msg.kind === "down"),
    );
  };
  const sent = (input: Kept) => input.sentAt !== undefined;

  const flush = (tab: TabId) => {
    const state = tabState(tab);
    const idle = Date.now() - (state.kept.at(-1)?.madeAt ?? 0) > MAX_IDLE_MS;
    if (idle && sift(tab, state, sent)) lose(tab);
    for (const input of state.kept) {
      if (sent(input)) continue;
      if (!options.send(input.msg)) return;
      input.sentAt = now();
    }
  };

  return {
    push({ msg, now: takesInput, epoch, keep }) {
      if (!takesInput && !keep) return false;
      const state = tabState(msg.tab);
      state.stamped += 1;
      const input: Kept = {
        msg: { ...(takesInput ? msg : late(msg, epoch)), iseq: state.stamped },
        epoch,
        keep,
        madeAt: Date.now(),
        sentAt: undefined,
      };
      state.kept.push(input);
      if (takesInput) flush(msg.tab);
      if (input.sentAt === undefined && !keep) {
        state.kept.pop();
        state.stamped -= 1;
        return false;
      }
      counters.stamped += 1;
      return true;
    },
    flush,
    cursors() {
      const cursors: ResumeCursor[] = [];
      for (const [tab, { kept }] of tabs) {
        const [first] = kept;
        if (first !== undefined)
          cursors.push({ tab, epoch: first.epoch ?? 0, nextSeq: first.msg.iseq });
      }
      return cursors;
    },
    resume(taken) {
      greeted = true;
      for (const [tab, state] of tabs) {
        const until = taken === undefined ? undefined : (taken[tab] ?? 0);
        const isTaken = ({ msg }: Kept) => msg.iseq <= (until ?? 0);
        const lost = sift(tab, state, (input) =>
          until === undefined ? false : input.keep || isTaken(input),
        );
        if (lost) lose(tab);
        for (const input of state.kept) {
          if (isTaken(input)) continue;
          input.sentAt = undefined;
          input.msg = late(input.msg, input.epoch);
        }
      }
    },
    lose,
    keepTabs(open, shown) {
      let lost = false;
      for (const [tab, state] of tabs) {
        if (open.includes(tab)) continue;
        if (sift(tab, state, sent)) lost = true;
        if (state.lostAt === undefined) continue;
        if (greeted) lost = true;
        found(tab);
      }
      greeted = false;
      if (lost) lose(shown);
    },
    lastStamped: (tab) => tabs.get(tab)?.stamped ?? 0,
    outstanding: (tab) => tabs.get(tab)?.kept.length ?? 0,
    onItsWay: (tab) => tabs.get(tab)?.kept.map(({ msg }) => msg) ?? [],
    pressOutstanding: (tab) => tabs.get(tab)?.kept.some(({ msg }) => msg.t === "ptr") ?? false,
    onAck(ack) {
      counters.acks += 1;
      let queue = held.get(ack.tab);
      if (queue === undefined) {
        queue = [];
        held.set(ack.tab, queue);
      }
      queue.push(ack);
      drain(ack.tab);
    },
    applied(tab, epoch, nextSeq) {
      applied.set(tab, { epoch, nextSeq });
      drain(tab);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    count(counter) {
      counters[counter] += 1;
    },
    stats() {
      const sorted = [...rttSamples].sort((a, b) => a - b);
      const at = (q: number) =>
        sorted.length === 0
          ? null
          : Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
      return { ...counters, ackRttP50: at(0.5), ackRttP95: at(0.95) };
    },
  };
}
