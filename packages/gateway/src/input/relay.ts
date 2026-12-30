/**
 * Gateway input dispatch: the driving viewer's pointer, key, text, value and scroll input, sent to
 * the page through CDP or its agent, one tab's input at a time in the order it came.
 *
 * Chromium takes a tab's mouse events in the order they are sent, and answers each once the page has
 * handled it. The next mouse event does not wait for that answer: on a busy page a press would
 * otherwise wait for the hover before it, and its release for the press. Nor does a wheel wait for the
 * wheel before it, whose answer comes three frames of the page later, or a letter for the letter before
 * it: on a slow machine the page fell seconds behind the typing. Everything else does, and a press
 * after wheels waits for them all: it is meant for what they bring under it.
 *
 * DOM pointer coordinates are resolved against the live recorder mirror. Each lookup waits for the
 * page's main thread, so a node of the top document is asked for its rect at once and only a node
 * of another frame is resolved through the frames first, and a press asks without waiting for the
 * hover before it. A hover reuses a rect for a moment. Once a button is pressed, its moves and
 * release land where the press did plus how far the pointer has moved since: what was pressed may
 * move with the pointer, as a slider's thumb does, and the mirror shows it there a moment late.
 * Pixel pointers carry the node-less sentinel and use their negotiated viewport coordinates
 * directly.
 *
 * A node's viewport coordinates from the viewer are where it is drawn in the replay, whose layout
 * and scroll are not the page's: in the page the same point is often another element (the
 * composer's permission toggle right below a message's Edit button). So a press, release or hover
 * whose node cannot be placed is never sent there. A press then tries the small ancestors the
 * viewer named (the toolbar of a button the page has just rendered anew); when none of them is in
 * the page it is dropped, with its release and drag, and logged. Only a wheel still uses the viewer's coordinates.
 */
import {
  MAX_KEY_TEXT,
  Mod,
  NODE_IN_FRAME_ERROR,
  type CaretPlace,
  type Down,
  type EditState,
  type InputUp,
  type PressPlace,
  type RectResult,
  type Up,
  type WheelPointResult,
  isAckedInput,
} from "@mirror/protocol";
import { resolveNode, type FrameHop, type ResolveNodeDeps } from "../browser/resolvenode";
import { withDeadline } from "../deadline";
import type { AgentLink, CdpSend } from "../types";
import { describeKey } from "./keymap";
import { createScrollAnnouncer, insideViewport, isWheelPoint } from "./scroll-announce";

/**
 * How long a busy page may take to say where a node is: it answers when it is free, and a large
 * application keeps its page busy for seconds while it starts. A press given up sooner was lost.
 */
const RECT_TIMEOUT_MS = 3_000;
/**
 * How long input waits for that when it need not: a wheel can go to the viewer's own point, and a
 * hover gives way to what comes after it. With nothing after it the pointer rests there, and no
 * other move would light the page up.
 */
const BRIEF_TIMEOUT_MS = 100;
/** How many of a press's anchors are tried (each is a rect round trip). */
const MAX_POINTER_ANCHORS = 3;
/** How long the page may take to note or put back its caret around a multi-line insert. */
const CARET_TAIL_TIMEOUT_MS = 1_000;
/**
 * Scrolls carry the absolute position, so a later one replaces an earlier one. Waiting longer for
 * a busy page only holds up the input queued behind it.
 */
const SCROLL_TIMEOUT_MS = 1_000;
/** A page that handles no input for so long has stopped, and leaving it is what helps. */
export const STALL_MS = 3_000;
/** A site keeps what was typed (a draft) once its field is quiet: so long at most is left for that. */
export const KEEPING_MS = 1_000;
/** Nobody waits longer than this to leave a page that is ever so far behind, as after a key held down. */
export const LEAVING_MS = 10_000;
const IFRAME_EDGE_INSET_PX = 0.01;

export interface InputRelayDeps {
  agentLink: AgentLink;
  send: CdpSend;
  /** Resolves when a text can be sent to the page (insert-text.ts). */
  textReady?(sessionId: string): Promise<void>;
  /** Private recorder bridge used for DOM RemoteObjects without a page-global helper. */
  callBridge?: ResolveNodeDeps["callBridge"];
  callFrame?: ResolveNodeDeps["callFrame"];
  /** Live targetId -> CDP sessionId, which changes when an out-of-process frame swaps process. */
  sessionFor(targetId: string): string | undefined;
  /**
   * Role state is injected by the WS/roles composition; a non-driver's input is always rejected.
   * This and allowsInput are asked as an input comes in: what the driver sent is done in its turn,
   * also when its connection is gone by then.
   */
  isDriver(viewerId: string): boolean;
  /**
   * The viewport epoch gate: false for a viewer whose last view-ack is not of the tab's current
   * viewport epoch, whose input is then dropped.
   */
  allowsInput(viewerId: string, tabId: string): boolean;
  /** What the page's focused field holds now; undefined when the page does not say. */
  focusedField?(tabId: string): Promise<EditState | null | undefined>;
  /** Whether a viewer's page of this epoch is still the tab's document (TabHub.showsDocument). */
  showsDocument?(tabId: string, epoch: number): boolean;
  /**
   * Accepted activity delays routine trim snapshots without coupling the relay to TabHub. A hover
   * (a move with no button held) is activity, but not input the picture view turns sharp for.
   */
  noteInput(tabId: string, hover: boolean): void;
  /** Browser zoom may divide scroll distances, unlike pointer coordinates (BrowserZoom.wheelScale). */
  wheelScale?(tabId: string): number;
  /**
   * Pixel-mode pointer input through the browser's own window (the pixel window), scaled by its
   * zoom. False, or no such dependency, sends it through CDP instead.
   */
  nativePointer?(
    message: Extract<Up, { t: "ptr" }>,
    point: { x: number; y: number },
  ): Promise<boolean>;
  /** Resolves once Chromium puts a point of the tab's view where the page has it (ScreencastController.zoomed). */
  zoomed?(tabId: string): Promise<void>;
  /** Current negotiated CSS-pixel viewport, used to clamp live rect coordinates. */
  viewportFor(tabId: string): { w: number; h: number } | undefined;
  /** `reason` is short Chinese text for the person, never anything from the page. */
  onValueStatus?(tabId: string, failed: boolean, reason?: string): void;
  /**
   * A scroll up is preceded by one trusted wheel at the scroller (scroll-announce.ts). Defaults to
   * on unless MIRROR_AGENT_HARDENING=0, where the agent dispatches its synthetic wheel instead.
   */
  announceScrollUp?: boolean;
  /**
   * An input's dispatch settled (input acks, acks.ts). A coalesced hover, wheel or scroll is
   * reported once, as the newest message it became.
   */
  onDispatched?(viewerId: string, msg: InputMsg, outcome: InputOutcome): void;
  /** The tab's queued input was discarded (resetTab, forgetTab). */
  onReset?(tabId: string): void;
  /** The tab is gone (forgetTab), after onReset. */
  onForget?(tabId: string): void;
  /**
   * The platform the page believes it runs on (the account's persona): "mac" binds editing
   * shortcuts to Meta, anything else to Ctrl. Select all is sent with the page's own modifier.
   */
  remotePlatform?(tabId: string): "mac" | "other";
  /** The pages run as on a phone. */
  phone?: boolean;
}

/** The viewer messages this relay dispatches: the protocol's input messages. */
export type InputMsg = InputUp;

/**
 * What became of an input. "refused": the page was not given it, as the tab has left the document it
 * was made for, or the viewer may not type there. "failed": it was tried, or `input-status` says why
 * it is held back.
 */
export type InputOutcome = "done" | "failed" | "refused";

/** Resolves true only when an authorized message reached its authoritative dispatch path. */
export type InputRelay = ((viewerId: string, msg: InputMsg) => Promise<boolean>) & {
  /**
   * The page takes no more of the input on its way: it is gone, or stands still. What Chromium has
   * is not waited for, and the rest is refused.
   */
  resetTab(tabId: string): void;
  /** No viewer is left: once its input is done, what that still holds down is let go. */
  viewerLeft(tabId: string): void;
  /** The tab is gone: drop everything kept for it, after discarding its inputs. */
  forgetTab(tabId: string): void;
  /** Tabs with any state kept (tests). */
  trackedTabs(): number;
  /**
   * Test-mode instrumentation; production callers need not expose it. Pointer input whose node
   * could not be placed: wheels sent to the viewer's coordinates, anything else dropped.
   */
  rectFallbacksFor(tabId: string): number;
  /**
   * Every tab whose page did not take a control's last value, as the `input-status` a newly
   * connected viewer needs: it starts from "all synced", and nothing else would tell it.
   */
  valueStatusMessages(): Extract<Down, { t: "input-status" }>[];
  /** Runs `task` in the tab's queue, after the input queued before it and before any after. */
  enqueue(tabId: string, task: () => Promise<void>): void;
  /**
   * Resolves once the page has handled what may have changed a field so far, and had as much time after
   * it as the person gave it (up to KEEPING_MS), or once it has handled none for STALL_MS, and after
   * LEAVING_MS in any case. What ends the page is not to take away what was typed before that.
   */
  handled(tabId: string): Promise<void>;
};

/** Why a control's value was not taken, in words for the person. Never quotes page content. */
export function valueFailureReason(error: unknown): string {
  const text = String(error ?? "");
  if (/timed out/i.test(text)) return "远端页面响应超时";
  if (/not found|another frame|no longer|detached|not a value control/i.test(text))
    return "远端控件已被页面替换";
  return "远端页面未接受这次输入";
}

const FAILURE_REPORT_INTERVAL_MS = 60_000;
const RECT_CACHE_MS = 120;
const RECT_CACHE_SWEEP = 256;
const lastFailureReports = new Map<string, number>();

/** Input goes wrong quietly otherwise. These hold ids and error text, never what was typed. */
function reportFailure(what: string, error: unknown): void {
  const message = `${what}: ${String(error).slice(0, 200)}`;
  const now = Date.now();
  if (now - (lastFailureReports.get(message) ?? 0) < FAILURE_REPORT_INTERVAL_MS) return;
  if (lastFailureReports.size > 100) lastFailureReports.clear();
  lastFailureReports.set(message, now);
  console.warn(`input: ${message}`);
}

/** What the relay keeps for one tab; a reset starts it anew, and input holding the old one stops. */
interface TabInput {
  readonly tab: string;
  /** Resolves with the reset; what waits for the page then goes on without it. */
  readonly over: Promise<void>;
  end(): void;
  /** The latest hover, wheel or scroll still waiting its turn; the next of its kind merges in. */
  waiting?: { viewerId: string; msg: InputMsg; result: Promise<boolean> } | undefined;
  /**
   * The last press, in the page and in the viewer; "dropped" when it was not made in the page, and
   * its drag and release are then dropped with it.
   */
  press?: { x: number; y: number; vx: number; vy: number } | "dropped" | undefined;
  touch?: Point | undefined;
  /**
   * A finger put down in a frame that has a process of its own. Chromium (measured in version 149) gives
   * the frame the touch, and of the tap that comes of it nothing, or one that lands too high, by about as
   * much as the frame is down the page, on what is above. So a finger that is lifted where it was is a
   * mouse's click there; one that moves is a finger's drag.
   */
  tap?: Point | undefined;
  /**
   * What lets go of a button or finger pressed in Chromium and not released yet: it stays down
   * until told otherwise, whatever happens to the page.
   */
  release?: { sessionId: string; method: string; params: Record<string, unknown> } | undefined;
  /** The control whose last value the page did not take, and why. */
  failedValue?: { reason: string; node: number } | undefined;
  /** Rects a hover may use again, by node. */
  readonly rects: Map<number, { at: number; value: ResolvedRect }>;
  rectFallbacks: number;
  /** Inputs waiting for their turn. */
  queued: number;
  /** Inputs other than hovers that the page has not handled yet: any may move what is on it. */
  unsettled: number;
  /** When the page last handled one. */
  handledAt: number;
  /** The newest that may change a field (isAckedInput): when it came, and once it is handled. */
  cameAt: number;
  taken?: Promise<unknown>;
  /** The newest input, once the page has handled it and those before it, and its kind. */
  handled?: Promise<unknown>;
  kind?: ReturnType<typeof kindOf>;
  /** The wheels Chromium has not answered yet, the oldest first: each until it does. */
  readonly wheels: Promise<void>[];
}

/**
 * What a hover, wheel or scroll still waiting becomes with the next one, or null when they stay
 * apart. Each wheel event waits for the page, and a trackpad sends far more of them than a busy
 * page can take: they are added together rather than left to scroll for seconds on.
 */
function merged(waiting: InputMsg, next: InputMsg): InputMsg | null {
  if (waiting.t === "scroll" && next.t === "scroll")
    return waiting.nodeId === next.nodeId ? next : null;
  if (waiting.t !== "ptr" || next.t !== "ptr" || waiting.kind !== next.kind) return null;
  if (next.kind !== "wheel") return next;
  if (waiting.mods !== next.mods) return null;
  return {
    ...next,
    dx: (waiting.dx ?? 0) + (next.dx ?? 0),
    dy: (waiting.dy ?? 0) + (next.dy ?? 0),
  };
}

const isHover = (msg: InputMsg) => msg.t === "ptr" && msg.kind === "move" && msg.buttons === 0;
/** Keys that edit a text or move in it, beside those that type a character. */
const EDITING_KEY = /^(?:Arrow(?:Left|Right|Up|Down)|Backspace|Delete|Home|End)$/;
/**
 * Inputs one after the other of the same such kind are sent without waiting for an answer. Any other key
 * may take the focus to a frame that has a process of its own, where Chromium sends the next one only
 * once the page has told it.
 */
const kindOf = (msg: InputMsg): "wheel" | "mouse" | "typing" | undefined => {
  if (msg.t === "key") {
    const plain = (msg.mods & (Mod.Ctrl | Mod.Meta | Mod.Alt)) === 0 && msg.caret === undefined;
    return plain && ([...msg.key].length === 1 || EDITING_KEY.test(msg.key)) ? "typing" : undefined;
  }
  if (msg.t !== "ptr") return undefined;
  if (msg.kind === "wheel") return "wheel";
  return msg.pointerType === "touch" ? undefined : "mouse";
};
/** Of the wheels sent, so many may be unanswered; those after them are added up meanwhile. */
const MOST_WHEELS = 4;

export function createInputRelay(deps: InputRelayDeps): InputRelay {
  // WebSocket callbacks may overlap. Serialize per tab so a fast `up` can never overtake a
  // slower `down` rect round-trip (the same ordering requirement applies to raw key pairs).
  const tails = new Map<string, Promise<void>>();
  const tabs = new Map<string, TabInput>();
  const stateFor = (tab: string): TabInput => {
    let state = tabs.get(tab);
    if (state === undefined) {
      let end!: () => void;
      const over = new Promise<void>((resolve) => (end = resolve));
      state = {
        tab,
        over,
        end,
        rects: new Map(),
        rectFallbacks: 0,
        queued: 0,
        unsettled: 0,
        cameAt: 0,
        handledAt: 0,
        wheels: [],
      };
      tabs.set(tab, state);
    }
    return state;
  };
  const valueSynced = (state: TabInput) => {
    if (state.failedValue === undefined) return;
    state.failedValue = undefined;
    deps.onValueStatus?.(state.tab, false);
  };
  const valueFailed = (state: TabInput, error: unknown, node: number) => {
    const reason = valueFailureReason(error);
    const previous = state.failedValue?.reason;
    state.failedValue = { reason, node };
    if (previous !== reason) deps.onValueStatus?.(state.tab, true, reason);
  };
  const resolverDeps: ResolveNodeDeps = {
    agentLink: deps.agentLink,
    send: deps.send,
    ...(deps.callBridge === undefined ? {} : { callBridge: deps.callBridge }),
    ...(deps.callFrame === undefined ? {} : { callFrame: deps.callFrame }),
    sessionFor: deps.sessionFor,
  };
  const scrollAnnouncer =
    (deps.announceScrollUp ?? process.env.MIRROR_AGENT_HARDENING !== "0")
      ? createScrollAnnouncer({ send: deps.send, locate: locateWheel })
      : undefined;

  /** Rects asked for before their input's turn. */
  const ahead = new WeakMap<InputMsg, Promise<ResolvedRect>>();
  const askAhead = (state: TabInput, msg: InputMsg | undefined) => {
    if (msg?.t !== "ptr" || msg.nodeId < 0) return;
    const answer = resolveRect(
      state,
      msg.nodeId,
      msg.kind,
      msg.kind === "down" ? pressOf(msg) : undefined,
    );
    answer.catch(() => undefined);
    ahead.set(msg, answer);
  };

  const chain = (tabId: string, run: Promise<unknown>) => {
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(tabId, tail);
    void tail.finally(() => {
      if (tails.get(tabId) === tail) tails.delete(tabId);
    });
  };
  const relay = ((viewerId, msg) => {
    const state = stateFor(msg.tab);
    const allowed = deps.isDriver(viewerId) && deps.allowsInput(viewerId, msg.tab);
    const mergeable =
      allowed && (isHover(msg) || msg.t === "scroll" || (msg.t === "ptr" && msg.kind === "wheel"));
    if (mergeable && state.waiting?.viewerId === viewerId) {
      const next = merged(state.waiting.msg, msg);
      if (next !== null) {
        state.waiting.msg = next;
        return state.waiting.result;
      }
    }
    // The page answers all it was asked as soon as it is free. Asked one after the other, the hover
    // under way, the one waiting behind it and the press would each wait for it to be free again.
    if (
      msg.t === "ptr" &&
      msg.kind === "down" &&
      tails.has(msg.tab) &&
      state.unsettled === 0 &&
      deps.isDriver(viewerId) &&
      deps.allowsInput(viewerId, msg.tab)
    ) {
      askAhead(state, state.waiting?.msg);
      askAhead(state, msg);
    }
    const settles = !isHover(msg);
    if (settles) state.unsettled += 1;
    let move: TabInput["waiting"];
    const before = state.handled;
    const kind = kindOf(msg);
    const waits = kind === undefined || kind !== state.kind;
    state.kind = kind;
    state.queued += 1;
    /** The input is on its way to the page, and the next may follow. */
    let sent!: () => void;
    const turn = new Promise<void>((done) => (sent = done));
    const result = (tails.get(msg.tab) ?? Promise.resolve()).then(async () => {
      state.queued -= 1;
      if (waits) await before;
      if (move !== undefined && state.waiting === move) state.waiting = undefined;
      // A merged hover, wheel or scroll is the newest message, and carries the newest iseq.
      const current = move?.msg ?? msg;
      let outcome: InputOutcome = "refused";
      /** Chromium has it: what comes of it is the page's doing. */
      let given = false;
      /** What Chromium was given before it is handled, so the page has come to this one. */
      let isNext = false;
      void Promise.resolve(before).then(() => (isNext = true));
      const give: CdpSend = (...command) => {
        given = true;
        return deps.send(...command);
      };
      try {
        if (allowed)
          outcome = await Promise.race([
            dispatch(viewerId, current, state, give, sent),
            state.over.then((): InputOutcome => (given && isNext ? "done" : "refused")),
          ]);
        return outcome === "done";
      } finally {
        await before;
        deps.onDispatched?.(viewerId, current, outcome);
        sent();
      }
    });
    // Anything else is a barrier: later moves and scrolls stay after it.
    state.waiting = move = mergeable ? { viewerId, msg, result } : undefined;
    state.handled = result
      .catch(() => undefined)
      .then(() => {
        if (!settles) return;
        state.unsettled -= 1;
        state.handledAt = Date.now();
      });
    if (isAckedInput(msg)) [state.cameAt, state.taken] = [Date.now(), state.handled];
    chain(msg.tab, turn);
    return result;
  }) as InputRelay;
  relay.enqueue = (tabId, task) => {
    const before = tabs.get(tabId)?.handled;
    chain(tabId, (tails.get(tabId) ?? Promise.resolve()).then(() => before).then(task));
  };
  relay.handled = async (tabId) => {
    const state = tabs.get(tabId);
    if (state?.taken === undefined) return;
    const asked = Date.now();
    const given = Math.min(asked - state.cameAt, KEEPING_MS);
    let isDone = false;
    const done = Promise.race([state.taken, state.over]).then(() => (isDone = true));
    for (let before = -1; !isDone && state.handledAt !== before;) {
      before = state.handledAt;
      const left = Math.min(STALL_MS, asked + LEAVING_MS - Date.now());
      if (left <= 0) return;
      await withDeadline(done, left, "the page has stopped").catch(() => undefined);
    }
    const left = state.handledAt + given - Date.now();
    if (isDone && tabs.get(tabId) === state && left > 0)
      await new Promise((resolve) => setTimeout(resolve, left));
  };
  relay.resetTab = (tabId) => {
    const state = tabs.get(tabId);
    tabs.delete(tabId);
    tails.delete(tabId);
    if (state !== undefined) {
      state.end();
      // The release queued behind the press is dropped with the rest.
      letGo(state);
      valueSynced(state);
    }
    deps.onReset?.(tabId);
  };
  relay.viewerLeft = (tabId) =>
    relay.enqueue(tabId, async () => {
      const state = tabs.get(tabId);
      if (state === undefined) return;
      letGo(state);
      valueSynced(state);
    });
  relay.forgetTab = (tabId) => {
    relay.resetTab(tabId);
    deps.onForget?.(tabId);
  };
  relay.trackedTabs = () => tabs.size;
  relay.rectFallbacksFor = (tabId) => tabs.get(tabId)?.rectFallbacks ?? 0;
  relay.valueStatusMessages = () =>
    [...tabs.values()].flatMap(({ tab, failedValue }) =>
      failedValue === undefined
        ? []
        : [{ t: "input-status", tab, failed: true, reason: failedValue.reason }],
    );
  return relay;

  /** The node ids of a message are of the document it was made on, which the tab has left. */
  function leftDocument(msg: { tab: string; epoch?: number }): boolean {
    return msg.epoch !== undefined && deps.showsDocument?.(msg.tab, msg.epoch) === false;
  }

  /** Releases what Chromium still holds down, when the viewer's own release will not come. */
  function letGo(state: TabInput): void {
    state.tap = undefined;
    if (state.release === undefined) return;
    const { sessionId, method, params } = state.release;
    state.release = undefined;
    void deps.send(sessionId, method, params).catch(() => undefined);
  }

  /** The page's caret around a multi-line insert (`caret-tail`); a failure only leaves it be. */
  async function caretTail(tab: string, phase: "mark" | "restore"): Promise<void> {
    try {
      const response = await withDeadline(
        deps.agentLink.sendCmd(tab, { cmd: "caret-tail", phase }),
        CARET_TAIL_TIMEOUT_MS,
        "caret-tail command timed out",
      );
      if (!response.ok) reportFailure(`caret-tail ${phase}`, response.err);
    } catch (error) {
      reportFailure(`caret-tail ${phase}`, error);
    }
  }

  function enterBlocked(state: TabInput, msg: Extract<InputMsg, { t: "key" }>): boolean {
    const failed = state.failedValue;
    if (failed === undefined) return false;
    return msg.expect?.node === undefined || msg.expect.node === failed.node;
  }

  async function dispatch(
    viewerId: string,
    msg: InputMsg,
    state: TabInput,
    give: CdpSend,
    sent: () => void,
  ): Promise<InputOutcome> {
    // A point in the picture is only good at the size it was made for.
    const picture = msg.t === "ptr" && msg.nodeId === -1;
    const valid = () =>
      tabs.get(msg.tab) === state && (!picture || deps.allowsInput(viewerId, msg.tab));
    if (!valid()) return "refused";
    // While a control's value (a select, a number, a date) may differ from what the person sees,
    // Enter would submit the stale one, so it stays blocked until a value gets through. Clicks are
    // let through: blocking them left no way to click back into the control to recover. An Enter
    // that says which field it was pressed in (`expect`) goes when that is another one, such as a
    // text field, whose text went to the page as keys.
    if (msg.t === "key" && msg.key === "Enter" && enterBlocked(state, msg)) return "failed";

    const sessionId = deps.sessionFor(msg.tab);
    if (sessionId === undefined) return "refused";
    deps.noteInput(msg.tab, isHover(msg));

    try {
      if ((msg.t === "key" || msg.t === "text") && msg.caret !== undefined) {
        await placeCaret(msg.tab, sessionId, msg.caret, valid);
        if (!valid()) return "refused";
      }
      // A pointer is let go also where the tab has left the page it was pressed in (nodePoint).
      if (msg.t !== "ptr" && leftDocument(msg)) return "refused";
      return (await deliver(viewerId, msg, state, sessionId, valid, give, sent))
        ? "done"
        : "failed";
    } catch (error) {
      reportFailure(`${msg.t} was dropped`, error);
      if (msg.t === "value" && valid()) valueFailed(state, error, msg.nodeId);
      // Navigation/detach can invalidate a session between authorization and dispatch. Input is
      // ephemeral; dropping that event is safer than turning a transient race into a WS failure.
      return "failed";
    }
  }

  /** Sends the input to the page; false when the page did not take it. */
  async function deliver(
    viewerId: string,
    msg: InputMsg,
    state: TabInput,
    sessionId: string,
    valid: () => boolean,
    give: CdpSend,
    sent: () => void,
  ): Promise<boolean> {
    switch (msg.t) {
      case "ptr":
        return dispatchPointer(viewerId, state, sessionId, msg, valid, give, sent);
      case "key": {
        const answer = dispatchKey(sessionId, msg, give);
        sent();
        await answer;
        return true;
      }
      case "text": {
        // Chrome inserts text with line breaks as paragraphs and leaves the caret some lines
        // short of its end (a paste): the page's agent puts it back.
        const lines = /[\r\n]/.test(msg.insert);
        if (lines) await caretTail(msg.tab, "mark");
        await deps.textReady?.(sessionId);
        if (!valid()) return false;
        await give(sessionId, "Input.insertText", { text: msg.insert });
        if (lines) await caretTail(msg.tab, "restore");
        return true;
      }
      case "value": {
        const resolved = await resolveNode(resolverDeps, msg.tab, msg.nodeId);
        if (!valid()) return false;
        const response = await deps.agentLink.sendCmd(
          resolved.targetId,
          {
            cmd: "value",
            nodeId: resolved.localId,
            value: msg.value,
            ...(msg.commit === undefined ? {} : { commit: msg.commit }),
            ...(msg.checked === undefined ? {} : { checked: msg.checked }),
            ...(msg.values === undefined ? {} : { values: msg.values }),
          },
          resolved.frameId,
        );
        if (!valid()) return false;
        if (response.ok) valueSynced(state);
        else valueFailed(state, response.err, msg.nodeId);
        return response.ok;
      }
      case "scroll": {
        const command = { cmd: "scroll", x: msg.x, y: msg.y } as const;
        const until = Date.now() + SCROLL_TIMEOUT_MS;
        const left = () => Math.max(BRIEF_TIMEOUT_MS, until - Date.now());
        // A real wheel first, so a page that follows its end sees a person scroll up. A busy page is
        // waited for with the first of them: without the wheel it would undo the scroll.
        await scrollAnnouncer
          ?.announce(msg.tab, sessionId, msg.nodeId, msg.y)
          .catch((error: unknown) => reportFailure("scroll-up wheel was dropped", error));
        if (!valid()) return false;
        // Protocol nodeId 0 is the top-level window sentinel, not an rrweb mirror node. Any other
        // node is first tried in the top document, which is where nearly all of them are.
        let response = await withDeadline(
          deps.agentLink.sendCmd(msg.tab, { ...command, nodeId: msg.nodeId }),
          left(),
          "scroll command timed out",
        );
        if (!response.ok && response.err === NODE_IN_FRAME_ERROR) {
          const resolved = await resolveNode(resolverDeps, msg.tab, msg.nodeId);
          if (!valid()) return false;
          response = await withDeadline(
            deps.agentLink.sendCmd(
              resolved.targetId,
              { ...command, nodeId: resolved.localId },
              resolved.frameId,
            ),
            left(),
            "scroll command timed out",
          );
        }
        if (!response.ok) reportFailure("scroll was dropped", response.err);
        return response.ok;
      }
    }
  }

  /** Takes the page's caret back to where the viewer knows it, if the page moved it in that text. */
  async function placeCaret(
    tab: string,
    sessionId: string,
    place: CaretPlace,
    valid: () => boolean,
  ): Promise<void> {
    const field = await deps.focusedField?.(tab);
    if (!field || field.hash !== place.hash) return;
    // A line break at the end is not in what the page says of its text.
    if (field.sel.every((at) => at === Math.min(place.at, field.len))) return;
    const start = place.from === "start";
    const [outward, inward] = start ? ["ArrowLeft", "ArrowRight"] : ["ArrowRight", "ArrowLeft"];
    const press = async (key: string, code: string, mods = 0) => {
      for (const kind of ["down", "up"] as const)
        await dispatchKey(sessionId, { t: "key", tab, kind, key, code, mods }, deps.send);
    };
    await press("a", "KeyA", Mod.Ctrl);
    await press(outward!, outward!);
    // In a long text this takes a while, and the page may go meanwhile.
    for (let count = 0; count < place.presses && count < field.len && valid(); count++)
      await press(inward!, inward!);
  }

  async function dispatchPointer(
    viewerId: string,
    state: TabInput,
    sessionId: string,
    msg: Extract<InputMsg, { t: "ptr" }>,
    valid: () => boolean,
    give: CdpSend,
    sent: () => void,
  ): Promise<boolean> {
    // A finger has no hover; the viewer's pre-press move only positions a mouse.
    if (msg.pointerType === "touch" && msg.kind === "move" && msg.buttons === 0) return true;
    await deps.zoomed?.(msg.tab);
    const point = await resolvePoint(state, msg);
    if (point === null || !valid()) return false;
    const { x, y } = point;
    if (msg.nodeId === -1 && (await deps.nativePointer?.(msg, { x, y }))) return true;
    if (!valid()) return false;
    if (msg.pointerType === "touch" && msg.kind !== "wheel") {
      const touch = { touchPoints: [{ x, y, id: 0 }], modifiers: msg.mods };
      const { tap } = state;
      state.tap = msg.kind === "down" && point.isApart ? { x, y } : undefined;
      if (state.tap) return true;
      if (tap && msg.kind === "up") {
        const click = { ...tap, modifiers: msg.mods, clickCount: 1 };
        for (const [type, buttons] of [
          ["mouseMoved", 0],
          ["mousePressed", 1],
          ["mouseReleased", 0],
        ] as const)
          await give(sessionId, "Input.dispatchMouseEvent", {
            ...{ ...click, type, buttons },
            button: type === "mouseMoved" ? "none" : "left",
          });
        return true;
      }
      if (tap) await startTouch(state, sessionId, tap, msg.mods, give);
      if (msg.kind === "up") {
        const previous = state.touch;
        state.touch = undefined;
        state.release = undefined;
        // touchEnd carries no points, so its changedTouches use the last move's location.
        if (previous && (previous.x !== x || previous.y !== y)) {
          await give(sessionId, "Input.dispatchTouchEvent", { ...touch, type: "touchMove" });
          if (!valid()) return false;
        }
        await give(sessionId, "Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
          modifiers: msg.mods,
        });
      } else if (msg.kind === "down") await startTouch(state, sessionId, { x, y }, msg.mods, give);
      else {
        state.touch = { x, y };
        await give(sessionId, "Input.dispatchTouchEvent", { ...touch, type: "touchMove" });
      }
      return true;
    }
    const common: Record<string, unknown> = {
      x,
      y,
      modifiers: msg.mods,
      buttons: msg.buttons,
    };
    const mouse = async (params: Record<string, unknown>) => {
      const answer = give(sessionId, "Input.dispatchMouseEvent", { ...common, ...params });
      sent();
      await answer;
      return true;
    };

    switch (msg.kind) {
      case "move":
        // Chromium ends a drag, such as selecting text, on a move without its button.
        return mouse({ type: "mouseMoved", button: heldButton(msg.buttons) });
      case "wheel": {
        const { wheels } = state;
        const answer = give(sessionId, "Input.dispatchMouseEvent", {
          ...common,
          type: "mouseWheel",
          button: "none",
          deltaX: finiteOr(msg.dx, 0) * (deps.wheelScale?.(msg.tab) ?? 1),
          deltaY: finiteOr(msg.dy, 0) * (deps.wheelScale?.(msg.tab) ?? 1),
        });
        const answered = () => void wheels.shift();
        wheels.push(answer.then(answered, answered));
        if (wheels.length < MOST_WHEELS) sent();
        else void wheels[0]!.then(sent);
        await answer;
        return true;
      }
      case "down":
      case "up":
        // Noted before it is sent: a reset meanwhile then releases it, and nothing else would.
        state.release =
          msg.kind === "up"
            ? undefined
            : {
                sessionId,
                method: "Input.dispatchMouseEvent",
                params: {
                  type: "mouseReleased",
                  x,
                  y,
                  button: mouseButton(msg.button),
                  buttons: 0,
                  clickCount: 1,
                  modifiers: 0,
                },
              };
        await mouse({
          type: msg.kind === "down" ? "mousePressed" : "mouseReleased",
          button: mouseButton(msg.button),
          clickCount: msg.clicks ?? 1,
        });
        // Input was locked meanwhile (a new size): the viewer's release is refused.
        if (msg.kind === "down" && deps.isDriver(viewerId) && !deps.allowsInput(viewerId, msg.tab))
          letGo(state);
        return true;
    }
  }

  async function startTouch(
    state: TabInput,
    sessionId: string,
    { x, y }: Point,
    modifiers: number,
    give: CdpSend,
  ): Promise<void> {
    state.touch = { x, y };
    // Canceled, not ended, which a page would take for a tap.
    state.release = {
      sessionId,
      method: "Input.dispatchTouchEvent",
      params: { type: "touchCancel", touchPoints: [], modifiers: 0 },
    };
    await give(sessionId, "Input.dispatchTouchEvent", {
      ...{ type: "touchStart", modifiers },
      touchPoints: [{ x, y, id: 0 }],
    });
  }

  /** Where the pointer goes in the page, or null when it is dropped. */
  async function resolvePoint(
    state: TabInput,
    msg: Extract<InputMsg, { t: "ptr" }>,
  ): Promise<Point | null> {
    const vx = finiteOr(msg.vx, 0);
    const vy = finiteOr(msg.vy, 0);
    const fallback = clampToViewport(msg.tab, vx, vy);
    // Pixel input has no recorder node. Avoid a doomed resolve/rect bridge round-trip while
    // retaining the same coordinate sanitation and dispatch authorization as DOM input.
    if (msg.nodeId === -1) return fallback;
    const { press } = state;
    if (msg.kind === "down" || msg.kind === "up") state.press = undefined;
    if (press !== undefined && (msg.kind === "up" || (msg.kind === "move" && msg.buttons !== 0))) {
      if (press === "dropped") return null;
      return clampToViewport(msg.tab, press.x + vx - press.vx, press.y + vy - press.vy);
    }
    const point = await nodePoint(state, msg, fallback);
    if (msg.kind === "down") state.press = point === null ? "dropped" : { ...point, vx, vy };
    return point;
  }

  /** The node's point, else the first of its anchors' in the page; null drops the input. */
  async function nodePoint(
    state: TabInput,
    msg: Extract<InputMsg, { t: "ptr" }>,
    fallback: Point,
  ): Promise<Point | null> {
    if (msg.kind !== "wheel" && leftDocument(msg)) {
      reportFailure(`pointer ${msg.kind} dropped`, "the tab has left the page it was made on");
      return null;
    }
    // Workbenches before 0.18.0 say no name: their stand-ins are pressed unseen, as they were.
    const name = typeof msg.name === "string" ? msg.name : undefined;
    const targets: { nodeId: number; rx: number; ry: number; press?: PressPlace }[] = [
      {
        nodeId: msg.nodeId,
        rx: msg.rx,
        ry: msg.ry,
        ...(msg.kind === "down" ? { press: pressOf(msg) } : {}),
      },
      ...(msg.kind === "down" && Array.isArray(msg.anchors)
        ? msg.anchors
            .slice(0, MAX_POINTER_ANCHORS)
            .filter((anchor) => typeof anchor === "object" && anchor !== null)
            .map((anchor) => ({
              ...anchor,
              ...(name === undefined
                ? {}
                : { press: { ...pressOf(msg), ...fractions(anchor), name } }),
            }))
        : []),
    ];
    let failure: unknown;
    for (const target of targets) {
      if (!Number.isSafeInteger(target.nodeId) || target.nodeId < 0) continue;
      let resolvedRect: ResolvedRect;
      try {
        const asked = target.nodeId === msg.nodeId ? ahead.get(msg) : undefined;
        resolvedRect = await placeRect(
          state,
          msg.kind,
          asked ?? resolveRect(state, target.nodeId, msg.kind, target.press),
        );
      } catch (error) {
        failure = error;
        continue;
      }
      const { press } = resolvedRect.rect;
      if (press === null) {
        failure = new Error("something else lies over the node");
        continue;
      }
      const { rx, ry } = press ?? target;
      const point = pointWithin(msg.tab, resolvedRect, rx, ry);
      if (point !== null) return { ...point, isApart: resolvedRect.isApart };
      failure = new Error("node is not shown in the page's viewport");
    }
    state.rectFallbacks += 1;
    if (msg.kind === "wheel") {
      reportFailure("wheel fell back to viewport coordinates", failure);
      return fallback;
    }
    reportFailure(`pointer ${msg.kind} dropped, its node is not in the page`, failure);
    return null;
  }

  /**
   * The point at rx/ry in a node's rect, kept inside the node's part of the viewport; null when no
   * part of the node is there (an empty or hidden node, or one scrolled out of the viewport).
   */
  function pointWithin(
    tabId: string,
    resolvedRect: ResolvedRect,
    rxValue: number,
    ryValue: number,
  ): Point | null {
    const { rect, iframeClip } = resolvedRect;
    // Clamp relative fractions as hostile/garbled wire values must not project beyond the node.
    const rx = clamp(finiteOr(rxValue, 0), 0, 1);
    const ry = clamp(finiteOr(ryValue, 0), 0, 1);
    let bounds = boundsForRect(rect);
    if (iframeClip !== undefined) bounds = intersectBounds(bounds, iframeClip);
    const viewport = deps.viewportFor(tabId);
    if (viewport !== undefined)
      bounds = intersectBounds(bounds, { left: 0, top: 0, right: viewport.w, bottom: viewport.h });
    if (bounds === undefined) return null;
    let x = rect.x + rx * rect.w;
    let y = rect.y + ry * rect.h;
    if (iframeClip !== undefined) {
      x = clampInto(x, iframeClip.left, iframeClip.right);
      y = clampInto(y, iframeClip.top, iframeClip.bottom);
    }
    if (x < bounds.left || x >= bounds.right) x = clampInto(x, bounds.left, bounds.right);
    if (y < bounds.top || y >= bounds.bottom) y = clampInto(y, bounds.top, bounds.bottom);
    return clampToViewport(tabId, x, y);
  }

  /** A node's rect for a pointer, waited for as long as this kind of input may wait. */
  async function placeRect(
    state: TabInput,
    kind: Extract<InputMsg, { t: "ptr" }>["kind"],
    answer: Promise<ResolvedRect>,
  ): Promise<ResolvedRect> {
    for (;;) {
      const found = await Promise.race([
        answer,
        new Promise<undefined>((done) => setTimeout(done, BRIEF_TIMEOUT_MS)),
      ]);
      if (found !== undefined) return found;
      if (kind === "wheel" || (kind === "move" && state.queued > 0))
        throw new Error("rect command timed out");
    }
  }

  async function resolveRect(
    { tab, rects }: TabInput,
    nodeId: number,
    kind: Extract<InputMsg, { t: "ptr" }>["kind"],
    press?: PressPlace,
  ): Promise<ResolvedRect> {
    const cacheable = kind === "move";
    const now = Date.now();
    const cached = rects.get(nodeId);
    if (cacheable && cached !== undefined && now - cached.at < RECT_CACHE_MS) return cached.value;
    // Entries are only good for a moment; once there are many, the stale ones go.
    if (rects.size > RECT_CACHE_SWEEP)
      for (const [node, { at }] of rects) if (now - at >= RECT_CACHE_MS) rects.delete(node);
    const value = await locateRect(tab, nodeId, press);
    if (cacheable) rects.set(nodeId, { at: Date.now(), value });
    return value;
  }

  async function locateRect(
    tabId: string,
    nodeId: number,
    press?: PressPlace,
  ): Promise<ResolvedRect> {
    const rectOf = (targetId: string, localId: number, frameId?: string) =>
      withDeadline(
        deps.agentLink.sendCmd(
          targetId,
          { cmd: "rect", nodeId: localId, ...(press === undefined ? {} : { press }) },
          frameId,
        ),
        RECT_TIMEOUT_MS,
        "rect command timed out",
      );
    const direct = await rectOf(tabId, nodeId);
    if (direct.ok && isRectResult(direct.data)) return { rect: direct.data };
    if (direct.ok || direct.err !== NODE_IN_FRAME_ERROR)
      throw new Error(direct.err ?? "rect command failed");
    const resolved = await resolveNode(resolverDeps, tabId, nodeId);
    const response = await rectOf(resolved.targetId, resolved.localId, resolved.frameId);
    if (!response.ok || !isRectResult(response.data))
      throw new Error(response.err ?? "rect command failed");
    if (resolved.frameHops.length === 0) return { rect: response.data };
    const composed = composeRemoteRect(
      response.data,
      resolved.frameHops,
      await frameRects(resolved.frameHops),
    );
    return { ...composed, isApart: resolved.targetId !== tabId };
  }

  /** The rect of each frame element on the way to a node inside out-of-process frames. */
  async function frameRects(frameHops: readonly FrameHop[]): Promise<RectResult[]> {
    const iframeRects: RectResult[] = [];
    for (const hop of frameHops) {
      const iframeResponse = await withDeadline(
        deps.agentLink.sendCmd(
          hop.targetId,
          {
            cmd: "rect",
            nodeId: hop.iframeNodeId,
          },
          hop.frameId,
        ),
        RECT_TIMEOUT_MS,
        "rect command timed out",
      );
      if (!iframeResponse.ok || !isRectResult(iframeResponse.data)) {
        throw new Error(iframeResponse.err ?? "iframe rect command failed");
      }
      iframeRects.push(iframeResponse.data);
    }
    return iframeRects;
  }

  /**
   * Where a trusted wheel scrolls this scroller up towards `y`, in the tab's viewport. The agent
   * that owns the node decides from the page's live position and its own hit testing; undefined
   * means no wheel (not a scroll up, no point that reaches the scroller, or an agent without it).
   */
  async function locateWheel(
    tabId: string,
    nodeId: number,
    y: number,
    briefly: boolean,
  ): Promise<WheelPointResult | undefined> {
    const ask = (targetId: string, localId: number, frameId?: string) =>
      withDeadline(
        deps.agentLink.sendCmd(targetId, { cmd: "wheelpoint", nodeId: localId, y }, frameId),
        briefly ? BRIEF_TIMEOUT_MS : SCROLL_TIMEOUT_MS,
        "wheelpoint command timed out",
      );
    const direct = await ask(tabId, nodeId);
    let point: unknown = direct.data;
    let iframeClip: Bounds | undefined;
    if (!direct.ok) {
      if (direct.err !== NODE_IN_FRAME_ERROR) return undefined;
      // A phone does not wheel, and a frame of another site does not take touches as its page does.
      // The wheel's scroll would come after the exact position and go past it.
      if (deps.phone === true) return undefined;
      const resolved = await resolveNode(resolverDeps, tabId, nodeId);
      const response = await ask(resolved.targetId, resolved.localId, resolved.frameId);
      if (!response.ok || !isWheelPoint(response.data)) return undefined;
      point = response.data;
      if (resolved.frameHops.length > 0) {
        const inner = response.data;
        const composed = composeRemoteRect(
          { x: inner.x, y: inner.y, w: 1, h: 1, visible: true },
          resolved.frameHops,
          await frameRects(resolved.frameHops),
        );
        point = { ...inner, x: composed.rect.x, y: composed.rect.y };
        iframeClip = composed.iframeClip;
      }
    }
    if (!isWheelPoint(point)) return undefined;
    return insideViewport(point, deps.viewportFor(tabId), iframeClip) ? point : undefined;
  }

  function clampToViewport(tabId: string, x: number, y: number): Point {
    const viewport = deps.viewportFor(tabId);
    if (viewport === undefined) return { x: Math.max(0, x), y: Math.max(0, y) };
    return {
      x: clamp(x, 0, Math.max(0, viewport.w - Number.EPSILON)),
      y: clamp(y, 0, Math.max(0, viewport.h - Number.EPSILON)),
    };
  }

  async function dispatchKey(
    sessionId: string,
    msg: Extract<InputMsg, { t: "key" }>,
    give: CdpSend,
  ): Promise<void> {
    if (
      ((msg.mods & (Mod.Ctrl | Mod.Meta)) !== 0 && msg.key.toLowerCase() === "v") ||
      ((msg.mods & Mod.Shift) !== 0 && msg.key === "Insert")
    )
      return;
    // Select all, undo and redo go with the page's own modifier (a Windows viewer's Ctrl+A on a Mac
    // persona moves to the line's start there; a Mac viewer's Cmd+A on Linux does nothing), and as
    // the editing command itself: Chromium's own key bindings follow the real OS, not the persona.
    const command = editingCommand(msg);
    const mods = command
      ? (msg.mods & ~(Mod.Ctrl | Mod.Meta)) |
        (deps.remotePlatform?.(msg.tab) === "mac" ? Mod.Meta : Mod.Ctrl)
      : msg.mods;
    const description = describeKey(msg.code, msg.key, mods);
    if (msg.kind === "up") {
      await give(sessionId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers: mods,
        key: description.key,
        code: description.code,
        windowsVirtualKeyCode: description.keyCode,
        location: description.location,
        isKeypad: description.location === 3,
      });
      return;
    }

    // The text a viewer saw this key type: typed as is, so that a phone's or another layout's
    // character is not remapped through the US table.
    const typed = keyText(msg);
    const text = typed ?? description.text;
    await give(sessionId, "Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      modifiers: mods,
      key: typed ?? description.key,
      code: description.code,
      text,
      unmodifiedText: text,
      windowsVirtualKeyCode: description.keyCode,
      location: description.location,
      isKeypad: description.location === 3,
      ...(command ? { commands: [command] } : {}),
    });
  }
}

interface Point {
  x: number;
  y: number;
  /** In a frame that has a process of its own. */
  isApart?: boolean | undefined;
}

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface ResolvedRect {
  rect: RectResult;
  iframeClip?: Bounds;
  isApart?: boolean;
}

function composeRemoteRect(
  childRect: RectResult,
  frameHops: readonly FrameHop[],
  iframeRects: readonly RectResult[],
): ResolvedRect {
  if (frameHops.length === 0 || frameHops.length !== iframeRects.length) {
    throw new Error("OOPIF rect composition received an invalid frame chain");
  }

  let x = childRect.x;
  let y = childRect.y;
  let iframeClip: Bounds | undefined;
  let visible = childRect.visible && childRect.w > 0 && childRect.h > 0;

  // Each child rect is relative to its own viewport. Walk inner-to-outer, translating both the
  // node and the accumulated clipping region through every iframe element.
  for (let index = iframeRects.length - 1; index >= 0; index -= 1) {
    const iframeRect = iframeRects[index]!;
    const contentX = iframeRect.x + (iframeRect.borderLeft ?? 0);
    const contentY = iframeRect.y + (iframeRect.borderTop ?? 0);
    x += contentX;
    y += contentY;
    if (iframeClip !== undefined) {
      iframeClip = translateBounds(iframeClip, contentX, contentY);
    }

    const iframeBounds = boundsForRect(iframeRect);
    if (iframeBounds === undefined) {
      throw new Error("OOPIF iframe has an empty dispatch rect");
    }
    iframeClip =
      iframeClip === undefined ? iframeBounds : intersectBounds(iframeClip, iframeBounds);
    if (iframeClip === undefined) {
      throw new Error("Nested OOPIF iframe rects do not overlap");
    }
    visible = visible && iframeRect.visible;
  }

  const rect = { ...childRect, x, y };
  if (iframeClip === undefined) throw new Error("OOPIF rect composition produced no clip");
  visible = visible && intersectBounds(boundsForRect(rect), iframeClip) !== undefined;
  return { rect: { ...rect, visible }, iframeClip };
}

function boundsForRect(rect: Pick<RectResult, "x" | "y" | "w" | "h">): Bounds | undefined {
  if (rect.w <= 0 || rect.h <= 0) return undefined;
  return {
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.w,
    bottom: rect.y + rect.h,
  };
}

function translateBounds(bounds: Bounds, x: number, y: number): Bounds {
  return {
    left: bounds.left + x,
    top: bounds.top + y,
    right: bounds.right + x,
    bottom: bounds.bottom + y,
  };
}

function intersectBounds(a: Bounds | undefined, b: Bounds): Bounds | undefined {
  if (a === undefined) return undefined;
  const intersection = {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
  return intersection.right > intersection.left && intersection.bottom > intersection.top
    ? intersection
    : undefined;
}

function clampInto(value: number, min: number, max: number): number {
  if (!(max > min)) throw new Error("Cannot clamp into an empty OOPIF rect");
  const inset = Math.min(IFRAME_EDGE_INSET_PX, (max - min) / 2);
  return clamp(value, min + inset, max - inset);
}

function isRectResult(value: unknown): value is RectResult {
  if (typeof value !== "object" || value === null) return false;
  const rect = value as Partial<RectResult>;
  return (
    [rect.x, rect.y, rect.w, rect.h].every(
      (part) => typeof part === "number" && Number.isFinite(part),
    ) && typeof rect.visible === "boolean"
  );
}

function mouseButton(button: 0 | 1 | 2 | undefined): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

/** The button a move carries, in the order of `MouseEvent.buttons`: left, right, middle. */
function heldButton(buttons: number): "none" | "left" | "right" | "middle" {
  if (buttons & 1) return "left";
  if (buttons & 2) return "right";
  if (buttons & 4) return "middle";
  return "none";
}

/** What the page is asked of a press: where in its node, and whether it stands alone. */
function pressOf(msg: Extract<InputMsg, { t: "ptr" }>): PressPlace {
  return { ...fractions(msg), ...(msg.clear === true ? { clear: true } : {}) };
}

function fractions({ rx, ry }: { rx: number; ry: number }): PressPlace {
  return { rx: clamp(finiteOr(rx, 0), 0, 1), ry: clamp(finiteOr(ry, 0), 0, 1) };
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** What Ctrl or Cmd with A, Z or Shift+Z does in a field, whichever the viewer's platform. */
function editingCommand(
  msg: Extract<InputMsg, { t: "key" }>,
): "selectAll" | "undo" | "redo" | undefined {
  if ((msg.mods & (Mod.Ctrl | Mod.Meta)) === 0 || (msg.mods & Mod.Alt) !== 0) return undefined;
  const shift = (msg.mods & Mod.Shift) !== 0;
  if (msg.key.toLowerCase() === "z") return shift ? "redo" : "undo";
  const isA = msg.code === "KeyA" || (msg.code === "" && msg.key.toLowerCase() === "a");
  return isA && !shift ? "selectAll" : undefined;
}

/** A key message's own typed text, when it is one a key could type. */
function keyText(msg: Extract<InputMsg, { t: "key" }>): string | undefined {
  const text = msg.text;
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_KEY_TEXT) return undefined;
  // Control characters are what Enter, Tab and Backspace type: those keep their own description.
  if (/[\u0000-\u001f\u007f]/.test(text)) return undefined;
  return text;
}
