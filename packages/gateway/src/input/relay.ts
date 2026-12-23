/**
 * Gateway input dispatch: the driving viewer's pointer, key, text, value and scroll input, sent to
 * the page through CDP or its agent, one tab's input at a time in the order it came.
 *
 * Chromium takes a tab's mouse events in the order they are sent, and answers each once the page has
 * handled it. The next mouse event does not wait for that answer: on a busy page a press would
 * otherwise wait for the hover before it, and its release for the press. Everything else does wait.
 *
 * DOM pointer coordinates are resolved against the live recorder mirror. Each lookup waits for the
 * page's main thread, so a node of the top document is asked for its rect at once and only a node
 * of another frame is resolved through the frames first. A hover reuses a rect for a moment. Once a
 * button is pressed, its moves and release land where the press did plus how far the pointer has
 * moved since: what was pressed may move with the pointer, as a slider's thumb does, and the mirror
 * shows it there a moment late. Pixel pointers carry the node-less sentinel and use their
 * negotiated viewport coordinates directly.
 *
 * A node's viewport coordinates from the viewer are where it is drawn in the replay, whose layout
 * and scroll are not the page's: in the page the same point is often another element (the
 * composer's permission toggle right below a message's Edit button). So a press, release or hover
 * whose node cannot be placed is never sent there. A press asks again, with more time, when the
 * page was too busy to answer, then tries the small ancestors the viewer named (the toolbar of a
 * button the page has just rendered anew); when none of them is in the page it is dropped, with
 * its release and drag, and logged. Only a wheel still uses the viewer's coordinates.
 */
import {
  MAX_KEY_TEXT,
  Mod,
  NODE_IN_FRAME_ERROR,
  type Down,
  type InputUp,
  type RectResult,
  type Up,
  type WheelPointResult,
} from "@mirror/protocol";
import { resolveNode, type FrameHop, type ResolveNodeDeps } from "../browser/resolvenode";
import { withDeadline } from "../deadline";
import type { AgentLink, CdpSend } from "../types";
import { describeKey } from "./keymap";
import { createScrollAnnouncer, insideViewport, isWheelPoint } from "./scroll-announce";

const DEFAULT_RECT_TIMEOUT_MS = 100;
/** A press's second ask for its node's rect, after the first timed out on a busy page. */
const PRESS_RECT_TIMEOUT_MS = 1_000;
/** How many of a press's anchors are tried (each is a rect round trip). */
const MAX_POINTER_ANCHORS = 3;
/** How long the page may take to note or put back its caret around a multi-line insert. */
const CARET_TAIL_TIMEOUT_MS = 1_000;
/**
 * Scrolls carry the absolute position, so a later one replaces an earlier one. Waiting longer for
 * a busy page only holds up the input queued behind it.
 */
const SCROLL_TIMEOUT_MS = 1_000;
const IFRAME_EDGE_INSET_PX = 0.01;

export interface InputRelayDeps {
  agentLink: AgentLink;
  send: CdpSend;
  /** Private recorder bridge used for DOM RemoteObjects without a page-global helper. */
  callBridge?: ResolveNodeDeps["callBridge"];
  callFrame?: ResolveNodeDeps["callFrame"];
  /** Live targetId -> CDP sessionId, which changes when an out-of-process frame swaps process. */
  sessionFor(targetId: string): string | undefined;
  /** Role state is injected by the WS/roles composition; non-drivers are always rejected. */
  isDriver(viewerId: string): boolean;
  /**
   * The viewport epoch gate: false for a viewer whose last view-ack is not of the tab's current
   * viewport epoch, whose input is then dropped.
   */
  allowsInput(viewerId: string, tabId: string): boolean;
  /** Whether a viewer's page of this epoch is still the tab's document (TabHub.showsDocument). */
  showsDocument?(tabId: string, epoch: number): boolean;
  /**
   * Accepted activity delays routine trim snapshots without coupling the relay to TabHub. A hover
   * (a move with no button held) is activity, but not input the picture view turns sharp for.
   */
  noteInput(tabId: string, hover: boolean): void;
  /** Browser zoom divides scroll distances, unlike pointer coordinates. */
  wheelScale?(tabId: string): number;
  /**
   * Pixel-mode pointer input through the browser's own window (the pixel window), scaled by its
   * zoom. False, or no such dependency, sends it through CDP instead.
   */
  nativePointer?(
    message: Extract<Up, { t: "ptr" }>,
    point: { x: number; y: number },
  ): Promise<boolean>;
  /** Current negotiated CSS-pixel viewport, used to clamp live rect coordinates. */
  viewportFor(tabId: string): { w: number; h: number } | undefined;
  rectTimeoutMs?: number;
  /** `reason` is short Chinese text for the person, never anything from the page. */
  onValueStatus?(tabId: string, failed: boolean, reason?: string): void;
  /**
   * A scroll up is preceded by one trusted wheel at the scroller (scroll-announce.ts). Defaults to
   * on unless MIRROR_AGENT_HARDENING=0, where the agent dispatches its synthetic wheel instead.
   */
  announceScrollUp?: boolean;
  /**
   * An input's dispatch settled (input acks, acks.ts): `ok` false when it was refused or failed.
   * A coalesced hover, wheel or scroll is reported once, as the newest message it became.
   */
  onDispatched?(viewerId: string, msg: InputMsg, ok: boolean): void;
  /**
   * Runs in the tab's queue right before the input is dispatched (the submit guard); false
   * refuses the input.
   */
  beforeDispatch?(viewerId: string, msg: InputMsg): Promise<boolean | void>;
  /** The tab's queued input was discarded (resetTab, forgetTab). */
  onReset?(tabId: string): void;
  /** The tab is gone (forgetTab), after onReset. */
  onForget?(tabId: string): void;
  /**
   * The platform the page believes it runs on (the account's persona): "mac" binds editing
   * shortcuts to Meta, anything else to Ctrl. Select all is sent with the page's own modifier.
   */
  remotePlatform?(tabId: string): "mac" | "other";
}

/** The viewer messages this relay dispatches: the protocol's input messages. */
export type InputMsg = InputUp;

/** Resolves true only when an authorized message reached its authoritative dispatch path. */
export type InputRelay = ((viewerId: string, msg: InputMsg) => Promise<boolean>) & {
  /** Discard queued and resolving inputs belonging to a dead renderer. */
  resetTab(tabId: string): void;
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
   * Every tab whose last field sync failed, as the `input-status` a newly connected viewer needs:
   * it starts from "all synced", and nothing else would tell it the field it sees is stale.
   */
  valueStatusMessages(): Extract<Down, { t: "input-status" }>[];
  /** Runs `task` in the tab's queue, after the input queued before it and before any after. */
  enqueue(tabId: string, task: () => Promise<void>): void;
};

/** Why a field sync failed, in words the person can act on. Never quotes page content. */
export function valueFailureReason(error: unknown): string {
  const text = String(error ?? "");
  if (/timed out/i.test(text)) return "远端页面响应超时";
  if (/not found|another frame|no longer|detached|not a value control/i.test(text))
    return "远端输入框已被页面替换";
  if (/does not match|update failed|edit failed/i.test(text)) return "远端编辑器未接受这次输入";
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
  /** The latest hover, wheel or scroll still waiting its turn; the next of its kind merges in. */
  waiting?: { viewerId: string; msg: InputMsg; result: Promise<boolean> } | undefined;
  /**
   * The last press, in the page and in the viewer; "dropped" when it was not made in the page, and
   * its drag and release are then dropped with it.
   */
  press?: { x: number; y: number; vx: number; vy: number } | "dropped" | undefined;
  touch?: Point | undefined;
  /**
   * What lets go of a button or finger pressed in Chromium and not released yet: it stays down
   * until told otherwise, whatever happens to the page.
   */
  release?: { sessionId: string; method: string; params: Record<string, unknown> } | undefined;
  /** Why the last field sync failed, and the field it was for. */
  failedValue?: { reason: string; node: number } | undefined;
  /** Rects a hover may use again, by node. */
  readonly rects: Map<number, { at: number; value: ResolvedRect }>;
  rectFallbacks: number;
  /** The newest input, once the page has handled it and those before it. */
  handled?: Promise<unknown>;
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
const isMouse = (msg: InputMsg) =>
  msg.t === "ptr" && msg.kind !== "wheel" && msg.pointerType !== "touch";

export function createInputRelay(deps: InputRelayDeps): InputRelay {
  const rectTimeoutMs = deps.rectTimeoutMs ?? DEFAULT_RECT_TIMEOUT_MS;
  if (!Number.isSafeInteger(rectTimeoutMs) || rectTimeoutMs < 1) {
    throw new RangeError("rectTimeoutMs must be a positive safe integer");
  }

  // WebSocket callbacks may overlap. Serialize per tab so a fast `up` can never overtake a
  // slower `down` rect round-trip (the same ordering requirement applies to raw key pairs).
  const tails = new Map<string, Promise<void>>();
  const tabs = new Map<string, TabInput>();
  const stateFor = (tab: string): TabInput => {
    let state = tabs.get(tab);
    if (state === undefined) tabs.set(tab, (state = { tab, rects: new Map(), rectFallbacks: 0 }));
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
    const mergeable =
      isHover(msg) || msg.t === "scroll" || (msg.t === "ptr" && msg.kind === "wheel");
    if (mergeable && state.waiting?.viewerId === viewerId) {
      const next = merged(state.waiting.msg, msg);
      if (next !== null) {
        state.waiting.msg = next;
        return state.waiting.result;
      }
    }
    let move: TabInput["waiting"];
    const before = state.handled;
    /** The input is on its way to the page, and the next may follow. */
    let sent!: () => void;
    const turn = new Promise<void>((done) => (sent = done));
    const result = (tails.get(msg.tab) ?? Promise.resolve()).then(async () => {
      if (!isMouse(msg)) await before;
      if (move !== undefined && state.waiting === move) state.waiting = undefined;
      // A merged hover, wheel or scroll is the newest message, and carries the newest iseq.
      const current = move?.msg ?? msg;
      let ok = false;
      try {
        const allowed = await deps.beforeDispatch?.(viewerId, current).catch(() => true);
        ok = allowed !== false && (await dispatch(viewerId, current, state, sent));
        return ok;
      } finally {
        await before;
        deps.onDispatched?.(viewerId, current, ok);
        sent();
      }
    });
    // Anything else is a barrier: later moves and scrolls stay after it.
    state.waiting = move = mergeable ? { viewerId, msg, result } : undefined;
    state.handled = result.catch(() => undefined);
    chain(msg.tab, turn);
    return result;
  }) as InputRelay;
  relay.enqueue = (tabId, task) => {
    const before = tabs.get(tabId)?.handled;
    chain(tabId, (tails.get(tabId) ?? Promise.resolve()).then(() => before).then(task));
  };
  relay.resetTab = (tabId) => {
    const state = tabs.get(tabId);
    tabs.delete(tabId);
    tails.delete(tabId);
    if (state !== undefined) {
      // The release queued behind the press is dropped with the rest.
      letGo(state);
      valueSynced(state);
    }
    deps.onReset?.(tabId);
  };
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
    const node = (msg.expect as { node?: unknown } | undefined)?.node;
    return typeof node !== "number" || node === failed.node;
  }

  async function dispatch(
    viewerId: string,
    msg: InputMsg,
    state: TabInput,
    sent: () => void,
  ): Promise<boolean> {
    const valid = () =>
      tabs.get(msg.tab) === state && deps.isDriver(viewerId) && deps.allowsInput(viewerId, msg.tab);
    if (!valid()) return false;
    // While the remote field may hold different text from what the person sees, Enter would
    // submit that stale text, so it stays blocked until a field sync succeeds. Clicks are let
    // through: a click cannot send the field's text, and blocking it left no way to click back
    // into the field (or anywhere else) to recover, so the person was stuck until a reload.
    // Only the field that failed is stale: an Enter that says which field it submits (`expect`,
    // single-writer input sends its text as keys, never as a value) goes when that is another one,
    // such as a text field after a select or checkbox the page refused.
    if (msg.t === "key" && msg.key === "Enter" && enterBlocked(state, msg)) return false;

    const sessionId = deps.sessionFor(msg.tab);
    if (sessionId === undefined) return false;
    deps.noteInput(msg.tab, isHover(msg));

    try {
      switch (msg.t) {
        case "ptr":
          return await dispatchPointer(state, sessionId, msg, valid, sent);
        case "key":
          await dispatchKey(sessionId, msg);
          return true;
        case "text": {
          // Chrome inserts text with line breaks as paragraphs and leaves the caret some lines
          // short of its end (a paste in single-writer input): the page's agent puts it back.
          const lines = /[\r\n]/.test(msg.insert);
          if (lines) await caretTail(msg.tab, "mark");
          await deps.send(sessionId, "Input.insertText", { text: msg.insert });
          if (lines) await caretTail(msg.tab, "restore");
          return true;
        }
        case "value": {
          if (leftDocument(msg)) return false;
          let resolved: Awaited<ReturnType<typeof resolveNode>>;
          try {
            resolved = await resolveNode(resolverDeps, msg.tab, msg.nodeId);
          } catch (error) {
            if (await typeIntoReplacement(state, sessionId, msg, error, valid)) return true;
            throw error;
          }
          if (!valid()) return false;
          const response = await deps.agentLink.sendCmd(
            resolved.targetId,
            {
              cmd: "value",
              nodeId: resolved.localId,
              value: msg.value,
              ...(msg.edit === undefined ? {} : { edit: msg.edit }),
              ...(msg.commit === undefined ? {} : { commit: msg.commit }),
              ...(msg.checked === undefined ? {} : { checked: msg.checked }),
              ...(msg.values === undefined ? {} : { values: msg.values }),
              ...(msg.selectionStart === undefined ? {} : { selectionStart: msg.selectionStart }),
              ...(msg.selectionEnd === undefined ? {} : { selectionEnd: msg.selectionEnd }),
              ...(typeof msg.base === "string" ? { base: msg.base } : {}),
            },
            resolved.frameId,
          );
          if (!valid()) return false;
          if (
            !response.ok &&
            (await typeIntoReplacement(state, sessionId, msg, response.err, valid))
          )
            return true;
          if (response.ok) valueSynced(state);
          else valueFailed(state, response.err, msg.nodeId);
          return response.ok;
        }
        case "scroll": {
          if (leftDocument(msg)) return false;
          const command = { cmd: "scroll", x: msg.x, y: msg.y } as const;
          // A real wheel first, so a page that follows its end sees a person scroll up.
          await scrollAnnouncer
            ?.announce(msg.tab, sessionId, msg.nodeId, msg.y)
            .catch((error: unknown) => reportFailure("scroll-up wheel was dropped", error));
          if (!valid()) return false;
          // Protocol nodeId 0 is the top-level window sentinel, not an rrweb mirror node. Any other
          // node is first tried in the top document, which is where nearly all of them are.
          let response = await withDeadline(
            deps.agentLink.sendCmd(msg.tab, { ...command, nodeId: msg.nodeId }),
            SCROLL_TIMEOUT_MS,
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
              SCROLL_TIMEOUT_MS,
              "scroll command timed out",
            );
          }
          if (!response.ok) reportFailure("scroll was dropped", response.err);
          return response.ok;
        }
      }
    } catch (error) {
      reportFailure(`${msg.t} was dropped`, error);
      if (msg.t === "value" && valid()) valueFailed(state, error, msg.nodeId);
      // Navigation/detach can invalidate a session between authorization and dispatch. Input is
      // ephemeral; dropping that event is safer than turning a transient race into a WS failure.
      return false;
    }
  }

  /**
   * Text typed into an editor the page has just replaced (a chat composer mounted anew after
   * sending) names a node that is gone. When the edit only added text at the end of what the
   * editor held, that text is typed where the page now has focus, as a key would be, instead of
   * being lost. Anything else stays a failed sync.
   */
  async function typeIntoReplacement(
    state: TabInput,
    sessionId: string,
    msg: Extract<InputMsg, { t: "value" }>,
    error: unknown,
    valid: () => boolean,
  ): Promise<boolean> {
    if (typeof msg.base !== "string" || !/not found|no longer|detached/i.test(String(error ?? "")))
      return false;
    const added = appendedText(msg.base, msg.value);
    if (added === null || !valid()) return false;
    await deps.send(sessionId, "Input.insertText", { text: added });
    valueSynced(state);
    return true;
  }

  async function dispatchPointer(
    state: TabInput,
    sessionId: string,
    msg: Extract<InputMsg, { t: "ptr" }>,
    valid: () => boolean,
    sent: () => void,
  ): Promise<boolean> {
    // A finger has no hover; the viewer's pre-press move only positions a mouse.
    if (msg.pointerType === "touch" && msg.kind === "move" && msg.buttons === 0) return true;
    const point = await resolvePoint(state, msg);
    if (point === null || !valid()) return false;
    const { x, y } = point;
    if (msg.nodeId === -1 && (await deps.nativePointer?.(msg, { x, y }))) return true;
    if (!valid()) return false;
    if (msg.pointerType === "touch" && msg.kind !== "wheel") {
      const touch = { touchPoints: [{ x, y, id: 0 }], modifiers: msg.mods };
      if (msg.kind === "up") {
        const previous = state.touch;
        state.touch = undefined;
        state.release = undefined;
        // touchEnd carries no points, so its changedTouches use the last move's location.
        if (previous && (previous.x !== x || previous.y !== y)) {
          await deps.send(sessionId, "Input.dispatchTouchEvent", { ...touch, type: "touchMove" });
          if (!valid()) return false;
        }
        await deps.send(sessionId, "Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
          modifiers: msg.mods,
        });
      } else {
        state.touch = { x, y };
        if (msg.kind === "down") {
          // Canceled, not ended, which a page would take for a tap.
          state.release = {
            sessionId,
            method: "Input.dispatchTouchEvent",
            params: { type: "touchCancel", touchPoints: [], modifiers: 0 },
          };
        }
        await deps.send(sessionId, "Input.dispatchTouchEvent", {
          ...touch,
          type: msg.kind === "down" ? "touchStart" : "touchMove",
        });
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
      const answer = deps.send(sessionId, "Input.dispatchMouseEvent", { ...common, ...params });
      sent();
      await answer;
      return true;
    };

    switch (msg.kind) {
      case "move":
        // Chromium ends a drag, such as selecting text, on a move without its button.
        return mouse({ type: "mouseMoved", button: heldButton(msg.buttons) });
      case "wheel":
        await deps.send(sessionId, "Input.dispatchMouseEvent", {
          ...common,
          type: "mouseWheel",
          button: "none",
          deltaX: finiteOr(msg.dx, 0) * (deps.wheelScale?.(msg.tab) ?? 1),
          deltaY: finiteOr(msg.dy, 0) * (deps.wheelScale?.(msg.tab) ?? 1),
        });
        return true;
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
        // Input was locked meanwhile (a new size, another driver): the viewer's release is refused.
        if (msg.kind === "down" && !valid()) letGo(state);
        return true;
    }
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
    const targets = [
      { nodeId: msg.nodeId, rx: msg.rx, ry: msg.ry },
      ...(msg.kind === "down" && Array.isArray(msg.anchors)
        ? msg.anchors.slice(0, MAX_POINTER_ANCHORS)
        : []),
    ];
    let failure: unknown;
    for (const target of targets) {
      if (typeof target !== "object" || target === null) continue;
      if (!Number.isSafeInteger(target.nodeId) || target.nodeId < 0) continue;
      let resolvedRect: ResolvedRect;
      try {
        resolvedRect = await placeRect(state, msg, target.nodeId);
      } catch (error) {
        failure = error;
        continue;
      }
      const point = pointWithin(msg.tab, resolvedRect, target.rx, target.ry);
      if (point !== null) return point;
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

  /** A node's rect for a pointer; a press or release asks once more when the page was busy. */
  async function placeRect(
    state: TabInput,
    msg: Extract<InputMsg, { t: "ptr" }>,
    nodeId: number,
  ): Promise<ResolvedRect> {
    try {
      return await resolveRect(state, nodeId, msg.kind === "move");
    } catch (error) {
      if ((msg.kind !== "down" && msg.kind !== "up") || !/timed out/.test(String(error)))
        throw error;
      return resolveRect(state, nodeId, false, Math.max(rectTimeoutMs, PRESS_RECT_TIMEOUT_MS));
    }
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

  async function resolveRect(
    { tab, rects }: TabInput,
    nodeId: number,
    cacheable: boolean,
    timeoutMs = rectTimeoutMs,
  ): Promise<ResolvedRect> {
    const now = Date.now();
    const cached = rects.get(nodeId);
    if (cacheable && cached !== undefined && now - cached.at < RECT_CACHE_MS) return cached.value;
    // Entries are only good for a moment; once there are many, the stale ones go.
    if (rects.size > RECT_CACHE_SWEEP)
      for (const [node, { at }] of rects) if (now - at >= RECT_CACHE_MS) rects.delete(node);
    const value = await locateRect(tab, nodeId, timeoutMs);
    if (cacheable) rects.set(nodeId, { at: Date.now(), value });
    return value;
  }

  async function locateRect(
    tabId: string,
    nodeId: number,
    timeoutMs: number,
  ): Promise<ResolvedRect> {
    const rectOf = (targetId: string, localId: number, frameId?: string) =>
      withDeadline(
        deps.agentLink.sendCmd(targetId, { cmd: "rect", nodeId: localId }, frameId),
        timeoutMs,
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
    return composeRemoteRect(
      response.data,
      resolved.frameHops,
      await frameRects(resolved.frameHops),
    );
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
        rectTimeoutMs,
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
  ): Promise<WheelPointResult | undefined> {
    const ask = (targetId: string, localId: number, frameId?: string) =>
      withDeadline(
        deps.agentLink.sendCmd(targetId, { cmd: "wheelpoint", nodeId: localId, y }, frameId),
        rectTimeoutMs,
        "wheelpoint command timed out",
      );
    const direct = await ask(tabId, nodeId);
    let point: unknown = direct.data;
    let iframeClip: Bounds | undefined;
    if (!direct.ok) {
      if (direct.err !== NODE_IN_FRAME_ERROR) return undefined;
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
  ): Promise<void> {
    if (
      ((msg.mods & (Mod.Ctrl | Mod.Meta)) !== 0 && msg.key.toLowerCase() === "v") ||
      ((msg.mods & Mod.Shift) !== 0 && msg.key === "Insert")
    )
      return;
    // Select all goes with the page's own modifier (a Windows viewer's Ctrl+A on a Mac persona
    // moves to the line's start there; a Mac viewer's Cmd+A on Linux does nothing), and as the
    // editing command itself: Chromium's own key bindings follow the real OS, not the persona.
    const selectAll = isSelectAll(msg);
    const mods = selectAll
      ? (msg.mods & ~(Mod.Ctrl | Mod.Meta)) |
        (deps.remotePlatform?.(msg.tab) === "mac" ? Mod.Meta : Mod.Ctrl)
      : msg.mods;
    const description = describeKey(msg.code, msg.key, mods);
    if (msg.kind === "up") {
      await deps.send(sessionId, "Input.dispatchKeyEvent", {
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

    // The text a viewer saw this key type (single-writer input): typed as is, so that a phone's
    // or another layout's character is not remapped through the US table.
    const typed = keyText(msg);
    const text = typed ?? description.text;
    await deps.send(sessionId, "Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      modifiers: mods,
      key: typed ?? description.key,
      code: description.code,
      text,
      unmodifiedText: text,
      windowsVirtualKeyCode: description.keyCode,
      location: description.location,
      isKeypad: description.location === 3,
      ...(selectAll ? { commands: ["selectAll"] } : {}),
    });
  }
}

interface Point {
  x: number;
  y: number;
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

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The text `value` adds at the end of `base`, or null when it changes anything else. */
function appendedText(base: string, value: string): string | null {
  if (value.length <= base.length || !value.startsWith(base)) return null;
  return value.slice(base.length);
}

/** Ctrl+A or Cmd+A alone (no Alt or Shift): select all, whichever the viewer's platform. */
function isSelectAll(msg: Extract<InputMsg, { t: "key" }>): boolean {
  return (
    (msg.mods & (Mod.Ctrl | Mod.Meta)) !== 0 &&
    (msg.mods & (Mod.Alt | Mod.Shift)) === 0 &&
    (msg.code === "KeyA" || (msg.code === "" && msg.key.toLowerCase() === "a"))
  );
}

/** A key message's own typed text, when it is one a key could type. */
function keyText(msg: Extract<InputMsg, { t: "key" }>): string | undefined {
  const text = msg.text;
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_KEY_TEXT) return undefined;
  // Control characters are what Enter, Tab and Backspace type: those keep their own description.
  if (/[\u0000-\u001f\u007f]/.test(text)) return undefined;
  return text;
}
