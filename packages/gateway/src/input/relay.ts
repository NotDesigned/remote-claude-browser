/**
 * Gateway input dispatch: the driving viewer's pointer, key, text, value and scroll input, sent to
 * the page through CDP or its agent, one tab's input at a time in the order it came.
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
  /** No input of the tab is waiting for its turn or being dispatched. */
  isIdle(tabId: string): boolean;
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

export function createInputRelay(deps: InputRelayDeps): InputRelay {
  const rectTimeoutMs = deps.rectTimeoutMs ?? DEFAULT_RECT_TIMEOUT_MS;
  if (!Number.isSafeInteger(rectTimeoutMs) || rectTimeoutMs < 1) {
    throw new RangeError("rectTimeoutMs must be a positive safe integer");
  }

  // WebSocket callbacks may overlap. Serialize per tab so a fast `up` can never overtake a
  // slower `down` rect round-trip (the same ordering requirement applies to raw key pairs).
  const tabTails = new Map<string, Promise<void>>();
  // The latest hover, wheel or scroll still waiting its turn; the next of its kind merges into it.
  const pendingMoves = new Map<
    string,
    {
      viewerId: string;
      msg: InputMsg;
      result: Promise<boolean>;
    }
  >();
  const generations = new Map<string, number>();
  const rectFallbacks = new Map<string, number>();
  /** Tab -> why its last field sync failed, and the field it was for. */
  const failedValues = new Map<string, { reason: string; node: number }>();
  const valueStatus = (tab: string, failed: boolean, reason?: string, node = -1) => {
    if (!failed) {
      if (!failedValues.delete(tab)) return;
      deps.onValueStatus?.(tab, false);
      return;
    }
    const why = reason ?? "远端页面未接受这次输入";
    const previous = failedValues.get(tab);
    failedValues.set(tab, { reason: why, node });
    if (previous?.reason === why) return;
    deps.onValueStatus?.(tab, true, why);
  };
  const rectCache = new Map<string, { at: number; value: ResolvedRect }>();
  /** Where the held button was pressed, in the page and in the viewer. */
  const presses = new Map<string, { x: number; y: number; vx: number; vy: number }>();
  /** Tabs whose last press was dropped: its drag and release are dropped with it. */
  const droppedPresses = new Set<string>();
  const touchPositions = new Map<string, Point>();
  /** A mouse button this relay pressed in Chromium and has not released yet. */
  const heldButtons = new Map<
    string,
    { sessionId: string; x: number; y: number; button: string }
  >();
  /** Chromium keeps a pressed button down until told otherwise, whatever happens to the page. */
  const releaseHeld = (tabId: string): void => {
    const held = heldButtons.get(tabId);
    if (held === undefined) return;
    heldButtons.delete(tabId);
    void deps
      .send(held.sessionId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: held.x,
        y: held.y,
        button: held.button,
        buttons: 0,
        clickCount: 1,
        modifiers: 0,
      })
      .catch(() => undefined);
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

  const relay = ((viewerId, msg) => {
    const generation = generations.get(msg.tab) ?? 0;
    const hover = msg.t === "ptr" && msg.kind === "move" && msg.buttons === 0;
    const wheel = msg.t === "ptr" && msg.kind === "wheel";
    const scroll = msg.t === "scroll";
    const pendingMove = pendingMoves.get(msg.tab);
    const pending = pendingMove?.viewerId === viewerId ? pendingMove.msg : undefined;
    if (hover && pending?.t === "ptr" && pending.kind === "move") {
      pendingMove!.msg = msg;
      return pendingMove!.result;
    }
    if (scroll && pending?.t === "scroll" && pending.nodeId === msg.nodeId) {
      pendingMove!.msg = msg;
      return pendingMove!.result;
    }
    // Each wheel event waits for the page. A trackpad sends far more of them than a busy page can
    // take, so ones still waiting are added together rather than left to scroll for seconds on.
    if (wheel && pending?.t === "ptr" && pending.kind === "wheel" && pending.mods === msg.mods) {
      pendingMove!.msg = {
        ...msg,
        dx: (pending.dx ?? 0) + (msg.dx ?? 0),
        dy: (pending.dy ?? 0) + (msg.dy ?? 0),
      };
      return pendingMove!.result;
    }
    // A click, drag or editor update is a barrier. Later moves and scrolls stay after that barrier.
    pendingMoves.delete(msg.tab);
    const prior = tabTails.get(msg.tab) ?? Promise.resolve();
    let move: ReturnType<typeof pendingMoves.get>;
    queued.set(msg.tab, (queued.get(msg.tab) ?? 0) + 1);
    const result = prior.then(async () => {
      if (move && pendingMoves.get(msg.tab) === move) pendingMoves.delete(msg.tab);
      // A merged hover, wheel or scroll is the newest message, and carries the newest iseq.
      const current = move?.msg ?? msg;
      let ok = false;
      try {
        const strict = (current.t === "text" || current.t === "key") && current.buffered === true;
        const allowed = await deps.beforeDispatch?.(viewerId, current).catch(() => !strict);
        if (strict && allowed !== true) return false;
        ok = allowed === false ? false : await dispatch(viewerId, current, generation);
        return ok;
      } finally {
        const left = (queued.get(msg.tab) ?? 1) - 1;
        if (left > 0) queued.set(msg.tab, left);
        else queued.delete(msg.tab);
        deps.onDispatched?.(viewerId, current, ok);
      }
    });
    if (hover || wheel || scroll) {
      move = { viewerId, msg, result };
      pendingMoves.set(msg.tab, move);
    }
    chain(msg.tab, result);
    return result;
  }) as InputRelay;
  /** Inputs of each tab queued or being dispatched. */
  const queued = new Map<string, number>();
  const chain = (tabId: string, run: Promise<unknown>) => {
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tabTails.set(tabId, tail);
    void tail.finally(() => {
      if (tabTails.get(tabId) === tail) tabTails.delete(tabId);
    });
  };
  relay.enqueue = (tabId, task) => {
    chain(tabId, (tabTails.get(tabId) ?? Promise.resolve()).then(task));
  };
  relay.isIdle = (tabId) => !queued.has(tabId);
  relay.resetTab = (tabId) => {
    // The release queued behind the press is dropped with the rest: send it now.
    releaseHeld(tabId);
    pendingMoves.delete(tabId);
    valueStatus(tabId, false);
    generations.set(tabId, (generations.get(tabId) ?? 0) + 1);
    tabTails.delete(tabId);
    for (const key of rectCache.keys()) if (key.startsWith(`${tabId}:`)) rectCache.delete(key);
    presses.delete(tabId);
    droppedPresses.delete(tabId);
    touchPositions.delete(tabId);
    deps.onReset?.(tabId);
  };
  relay.forgetTab = (tabId) => {
    relay.resetTab(tabId);
    // Inputs still resolving compare their generation; with none kept they find no session for
    // the closed tab and stop there.
    generations.delete(tabId);
    rectFallbacks.delete(tabId);
    failedValues.delete(tabId);
    deps.onForget?.(tabId);
  };
  relay.trackedTabs = () =>
    new Set([
      ...generations.keys(),
      ...rectFallbacks.keys(),
      ...failedValues.keys(),
      ...[...rectCache.keys()].map((key) => key.slice(0, key.lastIndexOf(":"))),
    ]).size;
  relay.rectFallbacksFor = (tabId) => rectFallbacks.get(tabId) ?? 0;
  relay.valueStatusMessages = () =>
    [...failedValues].map(([tab, { reason }]) => ({
      t: "input-status",
      tab,
      failed: true,
      reason,
    }));
  return relay;

  /** The page's caret around a multi-line insert (`caret-tail`); a failure only leaves it be. */
  async function caretTail(tab: string, phase: "mark" | "restore"): Promise<void> {
    try {
      const response = await withTimeout(
        deps.agentLink.sendCmd(tab, { cmd: "caret-tail", phase }),
        CARET_TAIL_TIMEOUT_MS,
      );
      if (!response.ok) reportFailure(`caret-tail ${phase}`, response.err);
    } catch (error) {
      reportFailure(`caret-tail ${phase}`, error);
    }
  }

  function enterBlocked(msg: Extract<InputMsg, { t: "key" }>): boolean {
    const failed = failedValues.get(msg.tab);
    if (failed === undefined) return false;
    const node = (msg.expect as { node?: unknown } | undefined)?.node;
    return typeof node !== "number" || failed.node < 0 || node === failed.node;
  }

  async function dispatch(viewerId: string, msg: InputMsg, generation: number): Promise<boolean> {
    const valid = () =>
      (generations.get(msg.tab) ?? 0) === generation &&
      deps.isDriver(viewerId) &&
      deps.allowsInput(viewerId, msg.tab);
    if (!valid()) return false;
    // While the remote field may hold different text from what the person sees, Enter would
    // submit that stale text, so it stays blocked until a field sync succeeds. Clicks are let
    // through: a click cannot send the field's text, and blocking it left no way to click back
    // into the field (or anywhere else) to recover, so the person was stuck until a reload.
    // Only the field that failed is stale: an Enter that says which field it submits (`expect`,
    // single-writer input sends its text as keys, never as a value) goes when that is another one,
    // such as a text field after a select or checkbox the page refused.
    if (msg.t === "key" && msg.key === "Enter" && enterBlocked(msg)) return false;

    const sessionId = deps.sessionFor(msg.tab);
    if (sessionId === undefined) return false;
    deps.noteInput(msg.tab, msg.t === "ptr" && msg.kind === "move" && msg.buttons === 0);

    try {
      switch (msg.t) {
        case "ptr":
          return await dispatchPointer(sessionId, msg, valid);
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
          let resolved: Awaited<ReturnType<typeof resolveNode>>;
          try {
            resolved = await resolveNode(resolverDeps, msg.tab, msg.nodeId);
          } catch (error) {
            if (await typeIntoReplacement(sessionId, msg, error, valid)) return true;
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
          if (!response.ok && (await typeIntoReplacement(sessionId, msg, response.err, valid)))
            return true;
          valueStatus(
            msg.tab,
            !response.ok,
            response.ok ? undefined : valueFailureReason(response.err),
            msg.nodeId,
          );
          return response.ok;
        }
        case "scroll": {
          const command = { cmd: "scroll", x: msg.x, y: msg.y } as const;
          // A real wheel first, so a page that follows its end sees a person scroll up.
          await scrollAnnouncer
            ?.announce(msg.tab, sessionId, msg.nodeId, msg.y)
            .catch((error: unknown) => reportFailure("scroll-up wheel was dropped", error));
          if (!valid()) return false;
          // Protocol nodeId 0 is the top-level window sentinel, not an rrweb mirror node. Any other
          // node is first tried in the top document, which is where nearly all of them are.
          let response = await withTimeout(
            deps.agentLink.sendCmd(msg.tab, { ...command, nodeId: msg.nodeId }),
            SCROLL_TIMEOUT_MS,
            "scroll",
          );
          if (!response.ok && response.err === NODE_IN_FRAME_ERROR) {
            const resolved = await resolveNode(resolverDeps, msg.tab, msg.nodeId);
            if (!valid()) return false;
            response = await withTimeout(
              deps.agentLink.sendCmd(
                resolved.targetId,
                { ...command, nodeId: resolved.localId },
                resolved.frameId,
              ),
              SCROLL_TIMEOUT_MS,
              "scroll",
            );
          }
          if (!response.ok) reportFailure("scroll was dropped", response.err);
          return response.ok;
        }
      }
    } catch (error) {
      reportFailure(`${msg.t} was dropped`, error);
      if (msg.t === "value" && valid())
        valueStatus(msg.tab, true, valueFailureReason(error), msg.nodeId);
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
    valueStatus(msg.tab, false);
    return true;
  }

  async function dispatchPointer(
    sessionId: string,
    msg: Extract<InputMsg, { t: "ptr" }>,
    valid: () => boolean,
  ): Promise<boolean> {
    // A finger has no hover; the viewer's pre-press move only positions a mouse.
    if (msg.pointerType === "touch" && msg.kind === "move" && msg.buttons === 0) return true;
    const point = await resolvePoint(msg);
    if (point === null || !valid()) return false;
    const { x, y } = point;
    if (msg.nodeId === -1 && (await deps.nativePointer?.(msg, { x, y }))) return true;
    if (!valid()) return false;
    if (msg.pointerType === "touch" && msg.kind !== "wheel") {
      const touch = { touchPoints: [{ x, y, id: 0 }], modifiers: msg.mods };
      if (msg.kind === "up") {
        const previous = touchPositions.get(msg.tab);
        touchPositions.delete(msg.tab);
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
        touchPositions.set(msg.tab, { x, y });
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

    switch (msg.kind) {
      case "move":
        await deps.send(sessionId, "Input.dispatchMouseEvent", {
          ...common,
          type: "mouseMoved",
          // Chromium ends a drag, such as selecting text, on a move without its button.
          button: heldButton(msg.buttons),
        });
        return true;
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
        if (msg.kind === "up") heldButtons.delete(msg.tab);
        await deps.send(sessionId, "Input.dispatchMouseEvent", {
          ...common,
          type: msg.kind === "down" ? "mousePressed" : "mouseReleased",
          button: mouseButton(msg.button),
          clickCount: msg.clicks ?? 1,
        });
        if (msg.kind === "down") {
          heldButtons.set(msg.tab, { sessionId, x, y, button: mouseButton(msg.button) });
          // Reset while the press was on its way: its release will never come through here.
          if (!valid()) releaseHeld(msg.tab);
        }
        return true;
    }
  }

  /** Where the pointer goes in the page, or null when it is dropped. */
  async function resolvePoint(msg: Extract<InputMsg, { t: "ptr" }>): Promise<Point | null> {
    const fallback = clampToViewport(msg.tab, finiteOr(msg.vx, 0), finiteOr(msg.vy, 0));
    // Pixel input has no recorder node. Avoid a doomed resolve/rect bridge round-trip while
    // retaining the same coordinate sanitation and dispatch authorization as DOM input.
    if (msg.nodeId === -1) return fallback;
    const press = presses.get(msg.tab);
    if (msg.kind === "down" || msg.kind === "up") presses.delete(msg.tab);
    const pressed = msg.kind === "up" || (msg.kind === "move" && msg.buttons !== 0);
    if (msg.kind === "down") droppedPresses.delete(msg.tab);
    else if (pressed && droppedPresses.has(msg.tab)) {
      // What was pressed was never pressed in the page: no drag and no release there either.
      if (msg.kind === "up") droppedPresses.delete(msg.tab);
      return null;
    }
    const vx = finiteOr(msg.vx, 0);
    const vy = finiteOr(msg.vy, 0);
    if (press !== undefined && pressed)
      return clampToViewport(msg.tab, press.x + vx - press.vx, press.y + vy - press.vy);
    const point = await nodePoint(msg, fallback);
    if (msg.kind === "down") {
      if (point === null) droppedPresses.add(msg.tab);
      else presses.set(msg.tab, { ...point, vx, vy });
    }
    return point;
  }

  /** The node's point, else the first of its anchors' in the page; null drops the input. */
  async function nodePoint(
    msg: Extract<InputMsg, { t: "ptr" }>,
    fallback: Point,
  ): Promise<Point | null> {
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
        resolvedRect = await placeRect(msg, target.nodeId);
      } catch (error) {
        failure = error;
        continue;
      }
      const point = pointWithin(msg.tab, resolvedRect, target.rx, target.ry);
      if (point !== null) return point;
      failure = new Error("node is not shown in the page's viewport");
    }
    rectFallbacks.set(msg.tab, (rectFallbacks.get(msg.tab) ?? 0) + 1);
    if (msg.kind === "wheel") {
      reportFailure("wheel fell back to viewport coordinates", failure);
      return fallback;
    }
    reportFailure(`pointer ${msg.kind} dropped, its node is not in the page`, failure);
    return null;
  }

  /** A node's rect for a pointer; a press or release asks once more when the page was busy. */
  async function placeRect(
    msg: Extract<InputMsg, { t: "ptr" }>,
    nodeId: number,
  ): Promise<ResolvedRect> {
    try {
      return await resolveRect(msg.tab, nodeId, msg.kind === "move");
    } catch (error) {
      if ((msg.kind !== "down" && msg.kind !== "up") || !/timed out/.test(String(error)))
        throw error;
      return resolveRect(msg.tab, nodeId, false, Math.max(rectTimeoutMs, PRESS_RECT_TIMEOUT_MS));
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
    tabId: string,
    nodeId: number,
    cacheable = false,
    timeoutMs = rectTimeoutMs,
  ): Promise<ResolvedRect> {
    const cacheKey = `${tabId}:${nodeId}`;
    const cached = rectCache.get(cacheKey);
    if (cacheable && cached !== undefined && Date.now() - cached.at < RECT_CACHE_MS)
      return cached.value;
    // Entries are only good for a moment; once there are many, the stale ones go.
    if (rectCache.size > RECT_CACHE_SWEEP)
      for (const [key, entry] of rectCache)
        if (Date.now() - entry.at >= RECT_CACHE_MS) rectCache.delete(key);
    const direct = await withTimeout(
      deps.agentLink.sendCmd(tabId, { cmd: "rect", nodeId }),
      timeoutMs,
    );
    if (direct.ok && isRectResult(direct.data)) {
      const value = { rect: direct.data };
      if (cacheable) rectCache.set(cacheKey, { at: Date.now(), value });
      return value;
    }
    if (direct.ok || direct.err !== NODE_IN_FRAME_ERROR)
      throw new Error(direct.err ?? "rect command failed");
    const resolved = await resolveNode(resolverDeps, tabId, nodeId);
    const response = await withTimeout(
      deps.agentLink.sendCmd(
        resolved.targetId,
        {
          cmd: "rect",
          nodeId: resolved.localId,
        },
        resolved.frameId,
      ),
      timeoutMs,
    );
    if (!response.ok || !isRectResult(response.data)) {
      throw new Error(response.err ?? "rect command failed");
    }
    if (resolved.frameHops.length === 0) {
      const value = { rect: response.data };
      if (cacheable) rectCache.set(cacheKey, { at: Date.now(), value });
      return value;
    }

    const iframeRects = await frameRects(resolved.frameHops);
    const value = composeRemoteRect(response.data, resolved.frameHops, iframeRects);
    if (cacheable) rectCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  /** The rect of each frame element on the way to a node inside out-of-process frames. */
  async function frameRects(frameHops: readonly FrameHop[]): Promise<RectResult[]> {
    const iframeRects: RectResult[] = [];
    for (const hop of frameHops) {
      const iframeResponse = await withTimeout(
        deps.agentLink.sendCmd(
          hop.targetId,
          {
            cmd: "rect",
            nodeId: hop.iframeNodeId,
          },
          hop.frameId,
        ),
        rectTimeoutMs,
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
      withTimeout(
        deps.agentLink.sendCmd(targetId, { cmd: "wheelpoint", nodeId: localId, y }, frameId),
        rectTimeoutMs,
        "wheelpoint",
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

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what = "rect"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} command timed out`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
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
