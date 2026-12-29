/**
 * One running mirror: the gateway socket, the presentation (page or pixel view), uploads,
 * downloads, clipboard and voice. It reports everything the shell shows as
 * RuntimeActions; useMirrorRuntime keeps those in a reducer and starts one of these per session.
 */
import type {
  ClientSlot,
  Down,
  InputAckMsg,
  InputUp,
  ResumeCursor,
  SocketUp,
  TabId,
  Up,
} from "@mirror/protocol";
import {
  CAP_LIVE_TREE,
  EventType,
  IncrementalSource,
  LOCAL_RESYNC_REASON,
  MAX_HELD_TABS,
  editHash,
  encodeResumeCursors,
  isAckedInput,
  isInputUp,
  isPhoneAgent,
  isTyping,
} from "@mirror/protocol";
import { apiRequest } from "../api";
import { createDownloadNotices } from "../auto-download";
import { isStale } from "../build-skew";
import { createClipboardWriter } from "../chrome/clipboard";
import { clientGatewayUrl, preferredPxQuality, type ViewMode } from "../client-session";
import { createCalm, STIRS, type Calm } from "../calm";
import { changedIn } from "../mirror-parts";
import { createServerClock } from "../clock";
import { attachMirrorInput } from "../input";
import { externalLink } from "../input/default-actions";
import { createInputResync, type InputResync } from "../input/resync-input";
import { createInputSequencer, type InputLabStats, type SettledAck } from "../input/input-seq";
import {
  createHybridInput,
  createHybridLab,
  type HybridInput,
  type HybridLab,
} from "../input/hybrid-input";
import { createKeyboardReveal, focusedCaretLine } from "../input/keyboard-reveal";
import { opensList, pressServesTyping } from "../input/page-controls";
import { FIXTURE_TAB, replayFixture } from "./fixture-replay";
import type { VoiceLink } from "../media/voice";
import { createMirror } from "../mirror";
import { EventPipeline } from "../pipeline";
import { createEchoFilter, localFieldText } from "../pipeline/echo";
import {
  createScrollFilter,
  replayScrollPosition,
  replayScroller,
  replayScrollerElement,
  scrolledFor,
  showsField,
  watchReplayScrollRestores,
} from "../pipeline/scroll";
import { atEnd, holdSight, scrolledInSight } from "../pipeline/sight";
import { createPresentation, editingIn, typingInPage } from "../presentation";
import {
  createLatencyProbe,
  createPictureLatencyProbe,
  type LatencyBreakdown,
} from "../latency-probe";
import { createRebuildRestoreHooks } from "../rebuild-restore";
import { createResyncController } from "../resync";
import type { LinkTarget } from "../shell-bar";
import { failureMessage } from "../polling";
import { createFileUploadRelay, type FileUploadRelay } from "../uploads";
import { connectGateway, type GatewayMessage, type GatewaySocket } from "../ws";
import type { RuntimeAction } from "./runtime-state";
import { viewStorage } from "./view-storage";

/** How long after a click on a mirror file input the page's file request belongs to that click. */
const MIRROR_PICKER_WINDOW_MS = 5_000;
/** The page has answered by then what somebody did last, as with a menu, and that is here. */
const ANSWERED_MS = 2_000;
/** Acks the inputlab keeps for smokes to read, newest last. */
const INPUT_LAB_LOG = 4_000;
/**
 * A composition unchanged for this long is one the person left open, as a phone's keyboard keeps the
 * last word composing: the page they read is not held back for it any longer. Its letters are then
 * typed as they stand, so it is far longer than anybody looks for a word among an IME's candidates.
 */
const COMPOSITION_REST_MS = 60_000;

/** What `window.__mirrorInputLab` offers with ?inputlab=1 (smokes and the HUD read it). */
export interface InputLabHandle {
  stats(): InputLabStats;
  /** Input to screen and its parts (latency-probe.ts), or null before an input was answered. */
  latency(): LatencyBreakdown | null;
  /** Every input-ack received, as received. */
  acks: InputAckMsg[];
  /** Every ack as it settled, after the replay applied it. */
  settled: Array<SettledAck & { at: number; localHash?: string }>;
  /** The newest iseq given to the tab's input. */
  lastStamped(tab: TabId): number;
  outstanding(tab: TabId): number;
  /**
   * Every typing echo window as it closed: how long after the field's last key, and what closed
   * it (an ack, the ceiling for one that does not come, or the decay timer).
   */
  windows: Array<{
    tab: TabId | null;
    nodeId: number;
    ms: number;
    how: "ack" | "liveness" | "decay";
    at: number;
  }>;
  /** Typing (hybrid-input.ts). */
  hybrid: {
    lab: HybridLab;
    model(): ReturnType<HybridInput["model"]>;
    local(): ReturnType<HybridInput["local"]>;
    idle(): boolean;
  };
}

export interface MirrorRuntimeOptions {
  host: HTMLElement;
  /** The client session; a fixture page has none. */
  sid: ClientSlot | undefined;
  /** Replay this recording instead of connecting. */
  fixturePath: string | null;
  /** The view the entry address or memory asks for, applied once tabs exist. */
  entryMode: ViewMode | null;
  /** This page's identity across reconnects. */
  connectionKey: string;
  dispatch(action: RuntimeAction): void;
  /** The shell is still on the page. */
  isMounted(): boolean;
  voice(): VoiceLink | null;
  linkTarget(): LinkTarget;
  /** The active tab is in pixel mode: only then are frame rates sampled. */
  pixelMode(): boolean;
  /** The shell's hidden file input, opened for a remote file request. */
  filePicker(): HTMLInputElement | null;
  /** Downloads closed on this page: they stay closed after a reconnect. */
  dismissedDownloads: Set<string>;
  /** The gateway ended the session. */
  onEnded(): void;
  /** The session is still there, but its browser could not be started. */
  onUnavailable(): void;
  /** Another page took the session over; this runtime has stopped. */
  onReplaced(): void;
  /** The runtime exists and can be stopped, before it connects. */
  onCreated(runtime: MirrorRuntime): void;
  /** To see the presses and keys in a document of the page before the page has them. */
  watchInput(doc: Document): () => void;
}

export interface MirrorRuntime {
  readonly disposed: boolean;
  readonly socket: GatewaySocket | null;
  /** What the shell asks of the remote browser, now or once a connection lost a moment ago is back. */
  send(message: SocketUp): void;
  presentation: ReturnType<typeof createPresentation>;
  inputResync: InputResync;
  uploads: FileUploadRelay;
  /** Files from the local picker: for the page's request or, where that has failed, a new one. */
  selectFiles(tab: TabId, input: HTMLInputElement): void;
  /** Stops staging a pasted file, if one is on its way. */
  abortUploadRequest(): void;
  /** Stops everything; safe to call more than once. */
  dispose(): void;
}

export function startMirrorRuntime(options: MirrorRuntimeOptions): MirrorRuntime {
  const { host, fixturePath } = options;
  let disposed = false;
  /** Once stopped, what is still on its way changes nothing shown. */
  const dispatch = (action: RuntimeAction) => {
    if (!disposed) options.dispatch(action);
  };
  const controller = new AbortController();
  const phone = isPhoneAgent(navigator.userAgent);
  let socket: GatewaySocket | null = null;
  /** What the shell is told of the connection. */
  let connection: Extract<RuntimeAction, { type: "connection" }> = {
    type: "connection",
    state: "connecting",
  };
  let sessionId: string | null = null;
  let uploadRequest: AbortController | null = null;
  const pageUrls = new Map<TabId, string>();
  const downloads = createDownloadNotices({ dismissed: options.dismissedDownloads, dispatch });
  const clipboard = createClipboardWriter({
    onCopied: () => dispatch({ type: "clipboard-error", message: null }),
    onError: () =>
      dispatch({ type: "clipboard-error", message: "复制失败，请允许浏览器访问剪贴板" }),
  });
  /** Text typed this recently may not have reached the page yet, where nothing tells of it. */
  const EDITABLE_TYPING_MS = 400;
  /** An editor's text is the page's, and only its nodes are this browser's: no more often than this. */
  const SAME_TEXT_COPY_MS = 1_000;
  const inputLabOn = new URLSearchParams(window.location.search).get("inputlab") === "1";
  /** One message on the wire; false without a connection to take it. */
  const transmit = (message: SocketUp): boolean => {
    if (socket?.send(message) !== true) return false;
    latency.sent(message);
    pictureLatency.sent(message);
    return true;
  };
  const sequencer = createInputSequencer({
    send: transmit,
    inView: (tab) => mirror.getActiveTab() === tab && mirror.getReplayer() !== null,
    onLost(tab, lost) {
      dispatch({ type: "input-lost", tab, lost });
      // Its fields may show what was typed: they are built anew from what the page has.
      if (lost && mirror.getEpoch(tab) !== undefined) resync.request(tab, "input given up");
    },
  });
  const pictureLatency = createPictureLatencyProbe({
    now: () => performance.now(),
    rtt: () => lastRtt,
  });
  const activeTab = () => mirror.getActiveTab();
  const isDriver = () => presentation.isDriver();
  const replayNode = (id: number) => mirror.getReplayer()?.getMirror().getNode(id) ?? null;
  const replayNodeId = (node: Node) => mirror.getReplayer()?.getMirror().getId(node) ?? -1;
  /** What the replay has at a point of the page, whose picture was pressed there. */
  const replayAt = (x: number, y: number) => presentation.copy()?.elementFromPoint(x, y) ?? null;
  /** The press under way serves typing, and so does its release. */
  let typingPress = false;
  /**
   * Input goes to the page only from the driver, in the tab and mode in view, and waits there for
   * the connection and the size (presentation.inputGoes). A hover, a scroll or a press on anything
   * typing does not depend on is only worth something now: the page may have moved on by then.
   * What names a node says which document's it is.
   */
  const sendDomInput = (input: InputUp): boolean => {
    const goes = presentation.inputGoes(input.tab, "dom");
    if (goes === "nowhere") return false;
    // Behind its picture the page is scrolled by that, but for what a field there scrolls itself.
    if (
      input.t === "scroll" &&
      presentation.pictured(input.tab) &&
      !presentation.fields.scrolls(replayNode(input.nodeId))
    )
      return false;
    const epoch = mirror.getEpoch(input.tab);
    // Another tab was chosen, and the page still in view until its own comes is not that tab's.
    if (epoch === undefined) {
      if (isTyping(input)) sequencer.lose(input.tab);
      return false;
    }
    const msg = "nodeId" in input ? { ...input, epoch } : input;
    const briefly = () => goes === "later" && presentation.brieflyLost() && hold(msg);
    if (!isAckedInput(msg)) return goes === "now" ? transmit(msg) : briefly();
    if (msg.t === "ptr" && msg.kind === "down")
      typingPress = pressServesTyping(replayNode(msg.nodeId));
    // Any other press is still wanted after a moment, not after a while.
    if (goes === "later" && msg.t === "ptr" && !typingPress) return briefly();
    return sequencer.push({
      msg,
      now: goes === "now",
      epoch,
      keep: msg.t !== "ptr" || typingPress,
    });
  };
  /**
   * What the person does while the connection is gone for a moment (presentation.ts, BRIEF_LOSS_MS),
   * in order, with the document it was done on. A hover or a turn of the wheel is only good now.
   */
  let waiting: { message: SocketUp; epoch: number | undefined }[] = [];
  const hold = (message: SocketUp): boolean => {
    if (message.t === "ptr" && message.kind !== "down" && message.kind !== "up") return false;
    // A page takes a tap that comes with others for a double tap, and a mouse's press for a press.
    const kept = message.t === "ptr" ? { ...message, pointerType: undefined } : message;
    if (kept.t === "scroll")
      waiting = waiting.filter(({ message: m }) => m.t !== "scroll" || m.nodeId !== kept.nodeId);
    waiting.push({ message: kept, epoch: isInputUp(kept) ? mirror.getEpoch(kept.tab) : undefined });
    return true;
  };
  const sendWaiting = () => {
    const due = waiting;
    waiting = [];
    for (const { message, epoch } of due)
      if (!isInputUp(message)) transmit(message);
      else if (epoch !== mirror.getEpoch(message.tab)) continue;
      else if (!isAckedInput(message)) transmit(message);
      else sequencer.push({ msg: message, now: true, epoch, keep: false });
  };
  /**
   * Asks for the page's copy of the focused editor (mirror.reconcileEditable). False when this
   * viewer cannot type in the active tab, so there is nothing to reconcile. `isOther`: the page has
   * another text there, as when it makes a list of what is typed.
   */
  const reconcileEditor = (nodeId?: number, isOther = false): boolean => {
    const tab = presentation.activeTab();
    if (tab === null || !presentation.canInput(tab, "dom") || mirror.getActiveTab() !== tab)
      return false;
    const wait = isOther ? 0 : copiedAt + SAME_TEXT_COPY_MS - performance.now();
    // The one that is typed in now: by then the focus may be in none, for which the page is built anew.
    const typedIn = nodeId ?? hybridInput.model()?.nodeId;
    if (wait > 0 && typedIn !== undefined) {
      copyTimer ??= setTimeout(() => {
        copyTimer = undefined;
        if (activeTab() === tab) reconcileEditor(typedIn);
      }, wait);
      return true;
    }
    clearTimeout(copyTimer);
    copyTimer = undefined;
    copiedAt = performance.now();
    mirror.reconcileEditable(LOCAL_RESYNC_REASON, nodeId);
    return true;
  };
  let copiedAt = Number.NEGATIVE_INFINITY;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const hybridLab = createHybridLab();
  const hybridInput: HybridInput = createHybridInput({
    active: isDriver,
    tab: activeTab,
    send: sendDomInput,
    lastStamped: sequencer.lastStamped,
    outstanding: sequencer.outstanding,
    onItsWay: sequencer.onItsWay,
    pressOutstanding: sequencer.pressOutstanding,
    getNodeId: replayNodeId,
    nodeFor: replayNode,
    site: () => /^\w+:\/\/[^/]+/.exec(pageUrls.get(activeTab() ?? "") ?? "")?.[0] ?? "",
    echo: { input: (focus) => echo.input(focus), sent: (focus) => echo.sent(focus) },
    passed(field, offset) {
      const [tab, replayer, line] = [activeTab(), mirror.getReplayer(), field.line(offset)];
      if (tab === null || replayer === null || line === null) return;
      for (const { box } of scrolledFor(field.element, line)) {
        const at = replayScroller(replayer, box);
        if (at !== null) scroll.back(tab, at.nodeId);
      }
    },
    broke(field, offset) {
      const [replayer, line] = [mirror.getReplayer(), field.line(offset)];
      if (replayer === null || line === null) return;
      for (const { box, to } of scrolledFor(field.element, line)) {
        const at = showsField(box, field.element) ? replayScroller(replayer, box) : null;
        if (at === null) continue;
        box.scrollTop = to;
        scroll.expectReplayScroll(at.nodeId, at.read().x, at.read().y);
      }
    },
    reconcile: reconcileEditor,
    onPasteFiles: (files) => uploadPastedFiles(activeTab(), files),
    ...(inputLabOn ? { lab: hybridLab } : {}),
  });
  // A phone's soft keyboard over the field being typed in: move the replay up above it.
  const keyboardReveal = createKeyboardReveal({
    view: window,
    host,
    editing: () => editingIn(host),
    caret: () => {
      const replay = mirror.getIframe()?.contentDocument;
      return replay ? focusedCaretLine(replay, document) : null;
    },
    contentBottom: () => mirror.getIframe()?.getBoundingClientRect().bottom ?? null,
  });
  // Typing can move the caret to a new line, under the keyboard.
  const revealOnInput = () => keyboardReveal.update();
  document.addEventListener("input", revealOnInput, true);
  document.addEventListener("keyup", revealOnInput, true);
  let replayAppliedFrame: number | null = null;
  /** When the IME composition open in the replay last changed; null without one (attachInteraction). */
  let composedAt: number | null = null;
  const echo = createEchoFilter({
    composing: () => composedAt !== null,
    onWindowClosed: (closed) => {
      if (!inputLabOn) return;
      inputLab.windows.push({ ...closed, tab: activeTab(), at: performance.now() });
      if (inputLab.windows.length > INPUT_LAB_LOG) inputLab.windows.shift();
    },
    acks: {
      enabled: isDriver,
      subscribe: (listener) =>
        sequencer.subscribe((settled) => {
          if (settled.tab === activeTab()) listener(settled);
        }),
      outstanding: () => {
        const tab = activeTab();
        return tab === null ? 0 : sequencer.outstanding(tab);
      },
      lastStamped: () => {
        const tab = activeTab();
        return tab === null ? 0 : sequencer.lastStamped(tab);
      },
    },
    // The reason asks the gateway to answer this page alone from its cached state, not every
    // viewer from a new page snapshot; the mirror takes only the focused editor from it.
    onContenteditableReconcile: (isOther) => {
      // The page's copy is taken only once every input is acknowledged.
      if (isDriver() && !hybridInput.idle()) return false;
      return reconcileEditor(undefined, isOther);
    },
    nodeFor: replayNode,
    ownsValue: (id, text) => hybridInput.pageValue(id, text),
    onMutation: hybridInput.pageMutation,
  });
  // A file input in the mirror opens its own picker, and the same click reaches the remote page.
  let mirrorPickerOpenedAt = Number.NEGATIVE_INFINITY;
  const uploads = createFileUploadRelay({
    // A finished upload needs no notice: the page shows the attachment itself.
    onState: (state) => {
      dispatch({ type: "upload", state: state?.phase === "done" ? null : state });
    },
    openPicker: (multiple) => {
      if (Date.now() - mirrorPickerOpenedAt < MIRROR_PICKER_WINDOW_MS) return true;
      const input = options.filePicker();
      if (input === null || typeof input.showPicker !== "function") return false;
      input.multiple = multiple;
      try {
        input.showPicker();
        return true;
      } catch {
        return false;
      }
    },
  });
  /** Who wants to know that other text fields are seen through the page's picture. */
  const fieldListeners = new Set<() => void>();
  /** The scroller that the page moved last. */
  let placed: number | null = null;
  /** The one that is where a scroll of the picture over it is. */
  let underPicture: Element | null = null;
  const scroll = createScrollFilter({
    send: sendDomInput,
    position: (nodeId) => replayScrollPosition(mirror.getReplayer(), nodeId),
    end(nodeId) {
      const scroller = replayScrollerElement(mirror.getReplayer(), nodeId);
      return scroller && scroller.scrollHeight - scroller.clientHeight;
    },
    typing(nodeId) {
      if (hybridInput.idle()) return false;
      const field = replayNode(hybridInput.model()?.nodeId ?? -1) as Element | null;
      const scroller = replayScrollerElement(mirror.getReplayer(), nodeId);
      return field !== null && scroller !== null && showsField(scroller, field);
    },
    place(nodeId, x, y) {
      placed = nodeId;
      const scroller = replayScrollerElement(mirror.getReplayer(), nodeId);
      if (scroller !== null && scroller === underPicture) return true;
      scroller?.scrollTo({ left: x, top: y, behavior: "instant" });
      return scroller !== null;
    },
  });
  // Pasted images become attachments of the remote page: stage the files, then open the
  // remote attachment input. Its `filepick` (also published over the socket) pairs with them.
  // Like typing, only the driver of a tab it can type in pastes, and only once the session is known.
  const uploadPastedFiles = (tab: TabId | null, files: File[]) => {
    if (tab === null) return;
    const goes = presentation.inputGoes(tab, "dom");
    if (goes === "now") void uploadFiles(tab, files);
    // Unlike text, files are not kept until then.
    if (goes === "later")
      uploadFailed(tab, files, "网页还没有准备好，没有粘贴上。请稍后再粘贴一次。");
  };
  const uploadFailed = (tab: TabId, files: File[], error: string) =>
    dispatch({
      type: "upload",
      state: {
        ...{ tab, phase: "error", loaded: 0, total: 0, error },
        ...{ multiple: files.length > 1, name: files[0]!.name },
      },
    });
  const uploadFiles = async (tab: TabId, files: File[]): Promise<void> => {
    const sid = sessionId;
    if (sid === null || files.length === 0) return;
    const name = files[0]!.name;
    uploadRequest?.abort();
    const request = new AbortController();
    uploadRequest = request;
    uploads.selectFiles(tab, files);
    dispatch({
      type: "upload",
      state: {
        tab,
        phase: "uploading",
        multiple: files.length > 1,
        loaded: 0,
        total: 0,
        name,
      },
    });
    try {
      const result = await apiRequest("POST /s/:sid/uploads/prepare", {
        params: { sid },
        body: { tab },
        signal: request.signal,
      });
      if (disposed || request.signal.aborted) return;
      uploads.handlePick(result, sid);
    } catch (error) {
      if (disposed || request.signal.aborted) return;
      uploads.clear();
      uploadFailed(tab, files, failureMessage(error, "上传失败，请重试。"));
    } finally {
      if (uploadRequest === request) uploadRequest = null;
    }
  };
  const pipeline = new EventPipeline()
    .use((event) => {
      // The browser already paints the local selection. rrweb would replace it with a
      // delayed range ordered by document position, losing the direction of a backward drag.
      if (
        event.type === EventType.IncrementalSnapshot &&
        event.data.source === IncrementalSource.Selection
      )
        return null;
      return event;
    })
    .use(echo)
    .use(scroll)
    .onReset(echo.reset)
    .onReset(scroll.reset);
  const restoreHooks = createRebuildRestoreHooks()
    .use(echo.restoreHook)
    .use(hybridInput.restoreHook);
  const clock = createServerClock();
  let lastRtt: number | null = null;
  const latency = createLatencyProbe({
    now: () => performance.now(),
    serverNow: clock.estimatedServerNow,
    rtt: () => lastRtt,
    nextFrame: (shown) => void requestAnimationFrame(shown),
  });
  const resync = createResyncController({
    send: (message) => socket?.send(message) ?? false,
    onStateChange: (state) => dispatch({ type: "resync", state }),
  });
  /** The gateway keeps each tab's current DOM (hello.caps tree1). */
  let liveTree = false;
  const sendHeld = (cursors: readonly ResumeCursor[]) => {
    if (!liveTree) return;
    socket?.send({
      t: "held",
      tabs: cursors
        .slice(0, MAX_HELD_TABS)
        .map((cursor) => [cursor.tab, cursor.epoch, cursor.nextSeq] as [string, number, number]),
    });
  };
  const calm: Calm = createCalm(
    window,
    () => presentation.busy(),
    () => mirror.wake(),
  );
  const mirror = createMirror({
    container: host,
    pipeline,
    // Each hidden tab costs this browser its page's memory, which a phone has least of.
    parkedTabs: phone ? 1 : 2,
    calm,
    rests: (replayer, data) =>
      calm.still(ANSWERED_MS) &&
      hybridInput.idle() &&
      !data.some((event) =>
        changedIn(event).some((id) =>
          presentation.fields.touches(replayer.getMirror().getNode(id) as Node | null),
        ),
      ),
    restoreHooks,
    arriving: () => socket?.receiving === true,
    rtc: {
      // A site's video has no other way here. Canvases are few on these pages, and blank is fine.
      requestCanvases: false,
      send(tab, lane, payload) {
        socket?.send({ t: "rtc-sig", tab, lane, payload });
      },
      onError(error) {
        console.warn("mirror media WebRTC unavailable", error);
      },
    },
    onSnapshotApplied(snapshot) {
      if (disposed) return;
      resync.recovered(snapshot.tab);
      presentation.snapshotApplied(snapshot);
    },
    onStyled: () => presentation.styled(),
    onViewportResized(tab, size) {
      if (!disposed) presentation.remoteViewport(tab, size);
    },
    requestResync(tab, reason) {
      resync.request(tab, reason);
    },
    // The gateway spaces these out itself, and they rebuild nothing. With the live tree, naming
    // the editor gets just its subtree back.
    requestCatchUp: (tab, reason, node) =>
      socket?.send({
        t: "resync-req",
        tab,
        reason,
        ...(liveTree && node !== undefined ? { node } : {}),
      }) ?? false,
    // Synchronous, so that it always comes before the tab activation it may precede.
    onHeldChange: (cursors) => sendHeld(cursors),
    editableBusy: () =>
      isDriver() ? !hybridInput.takesCopy() : echo.typingWithin(EDITABLE_TYPING_MS),
    onApplied: (tab, epoch, nextSeq) => {
      sequencer.applied(tab, epoch, nextSeq);
      // The field may have grown a line, or the page moved it.
      keyboardReveal.update();
      presentation.changed();
      // The page may have changed the field by itself (a late clear): reseed once per frame.
      if (replayAppliedFrame === null && isDriver())
        replayAppliedFrame = requestAnimationFrame(() => {
          replayAppliedFrame = null;
          hybridInput.replayApplied();
        });
    },
    composition: {
      open: () =>
        composedAt !== null &&
        performance.now() - composedAt < COMPOSITION_REST_MS &&
        hybridInput.composing(),
      send: hybridInput.flush,
    },
    onEditablePatching: hybridInput.look,
    onEditablePatched: () => {
      echo.settled();
      hybridInput.patched();
    },
    watchReplayer: (_tab, replayer) => watchReplayScrollRestores(replayer, scroll),
    applying(tab, replayer, resize) {
      // What the page's changes do to a scroller here (what is in sight held in place, a shorter
      // page) is nobody's scroll.
      const held = scroll.scrolled(tab);
      const nodes = new Set(scroll.scrollers(tab));
      // Sizes also move what has never been scrolled since the page was built here.
      if (resize !== undefined)
        for (const scroller of scrolledInSight(replayer.iframe.contentDocument!))
          nodes.add(replayScroller(replayer, scroller)?.nodeId ?? -1);
      const settle = [...nodes].flatMap((nodeId) => {
        const scroller = replayScrollerElement(replayer, nodeId);
        if (scroller === null) return [];
        const before = scroller.scrollTop;
        const toEnd = () => {
          scroller.scrollTop = scroller.scrollHeight;
          scroll.keptEnd(tab, nodeId);
        };
        // What the browser there does over a picture above: at the end too, but not at the top.
        const pictures = resize === "pictures";
        const holds = pictures ? before > 0 : nodeId === held;
        const hold =
          resize === "ahead" && atEnd(scroller)
            ? toEnd
            : holds
              ? holdSight(scroller, pictures)
              : () => {};
        return [
          () => {
            // Where the page itself moved it, that is its place.
            if (placed !== nodeId) hold();
            const { scrollLeft, scrollTop } = scroller;
            if (scrollTop !== before) scroll.kept(tab, nodeId, scrollLeft, scrollTop);
            // The copies here can have come before, and moved it.
            if (resize === "moving pictures" && nodeId !== held) scroll.toPage(tab, nodeId);
          },
        ];
      });
      placed = null;
      const caret = hybridInput.playing();
      return () => {
        settle.forEach((done) => done());
        if (resize === "page") scroll.pageResized(tab);
        caret();
      };
    },
    scrolls: {
      gliding: scroll.gliding,
      expected(replayer, scroller) {
        const at = replayScroller(replayer, scroller);
        if (at !== null) scroll.expectReplayScroll(at.nodeId, at.read().x, at.read().y);
      },
      shifted(tab, replayer, scroller) {
        const at = replayScroller(replayer, scroller);
        if (at !== null) scroll.kept(tab, at.nodeId, at.read().x, at.read().y);
      },
    },
    attachInteraction(tab, replayer) {
      // A press inside the mirror happens in its frame, out of the page's listeners' sight.
      const frame = replayer.iframe.contentWindow;
      const unlock = () => options.voice()?.unlock();
      frame?.addEventListener("pointerdown", unlock, true);
      frame?.addEventListener("keydown", unlock, true);
      // What is done to the page itself, as in a field that is seen through its picture, finds it as it is.
      const touched = (event: Event) => {
        calm.stir(event);
        mirror.wake();
      };
      for (const type of STIRS) frame?.addEventListener(type, touched, true);
      const compositionChange = () => (composedAt = performance.now());
      const compositionEnd = () => {
        if (composedAt === null) return;
        composedAt = null;
        echo.compositionEnded();
        // Once its text went out, and unless the next one began at once (a Korean syllable).
        setTimeout(mirror.compositionEnded);
      };
      // Some IMEs never send compositionend: input that is not part of a composition ends it all
      // the same. Leaving the field does not: a keyboard may commit the word after the blur.
      const inputEvent = (event: Event) => {
        if ((event as InputEvent).isComposing === false) compositionEnd();
      };
      frame?.addEventListener("compositionstart", compositionChange, true);
      frame?.addEventListener("compositionupdate", compositionChange, true);
      frame?.addEventListener("compositionend", compositionEnd, true);
      frame?.addEventListener("input", inputEvent, true);
      // A parked page gets its interaction again each time it is shown: these must not pile up.
      const unlockCleanup = () => {
        // The page goes, and with it the letters of a composition that waited for a word.
        if (hybridInput.composing()) sequencer.lose(tab);
        frame?.removeEventListener("pointerdown", unlock, true);
        frame?.removeEventListener("keydown", unlock, true);
        for (const type of STIRS) frame?.removeEventListener(type, touched, true);
        frame?.removeEventListener("compositionstart", compositionChange, true);
        frame?.removeEventListener("compositionupdate", compositionChange, true);
        frame?.removeEventListener("compositionend", compositionEnd, true);
        frame?.removeEventListener("input", inputEvent, true);
        compositionEnd();
      };
      const detachInput = attachMirrorInput({
        replayer,
        tab,
        watch(doc) {
          const stops = [options.watchInput(doc), presentation.passScrolls(doc)];
          doc.addEventListener("input", presentation.changed, true);
          return () => {
            for (const stop of stops) stop();
            doc.removeEventListener("input", presentation.changed, true);
          };
        },
        picture: {
          keyboard: () => presentation.keyboard(),
          sees: (field) => presentation.fields.has(field),
          onFields(listener) {
            fieldListeners.add(listener);
            return () => fieldListeners.delete(listener);
          },
        },
        hybrid: hybridInput,
        acks: {
          pressOutstanding: () => sequencer.pressOutstanding(tab),
          outstanding: () => sequencer.outstanding(tab) > 0,
          subscribe: (listener) =>
            sequencer.subscribe((settled) => {
              if (settled.tab === tab) listener(settled);
            }),
        },
        send: (message) => {
          if (sendDomInput(message) && message.t === "value") lastValues.set(tab, message);
        },
        onEditableFocus: echo.setFocused,
        onEditableInput: echo.input,
        onFileSelection: (tab, input) => {
          if (presentation.canInput(tab, "dom")) uploads.select(tab, input);
          else input.value = "";
        },
        linkToOpen: (target) =>
          options.linkTarget() === "device" ? externalLink(target, pageUrls.get(tab)) : null,
        openLink: (url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        },
        onFilePickerOpened: () => {
          mirrorPickerOpenedAt = Date.now();
        },
        onFilePickerCanceled: (tab) => uploads.cancelPick(tab),
        onPasteFiles: uploadPastedFiles,
        scrollFilter: scroll,
      });
      return () => {
        unlockCleanup();
        detachInput();
      };
    },
  });
  let paintedFrames = 0;
  let gatewayFrames = { capture: 0, encode: 0, drop: 0 };
  const presentation = createPresentation({
    host,
    mirror,
    send: transmit,
    entryTab: new URLSearchParams(window.location.search).get("tab"),
    entryMode: options.entryMode,
    preferredQuality: () => preferredPxQuality(viewStorage()),
    onLeaveTab: hybridInput.flush,
    onTab: (tab) => dispatch({ type: "active-tab", tab }),
    onViewMode: (mode) => dispatch({ type: "view-mode", mode }),
    onTabMode: (tab, mode) => dispatch({ type: "tab-mode", tab, mode }),
    pictureInput(message, now) {
      // Only a press that sends what is typed leaves the page's field its focus (beforePress).
      if (message.t === "ptr" && message.kind === "down") typingPress = typingInPage(host);
      // A point in the picture, or a key for it, is good now, or a moment later. A press that sends
      // what is typed waits with that, in its turn.
      const waits = message.t === "ptr" && isAckedInput(message) && typingPress;
      if (!now && !waits) {
        if (presentation.brieflyLost()) hold(message);
        return;
      }
      if (!isAckedInput(message)) return void transmit(message);
      const epoch = now ? undefined : mirror.getEpoch(message.tab);
      const msg = message.t === "ptr" ? { ...message, epoch } : message;
      sequencer.push({ msg, now, epoch, keep: waits });
    },
    onGone() {
      waiting = [];
      dispatch(connection);
    },
    onInputReady: (ready) => {
      const tab = activeTab();
      if (ready && tab !== null) sequencer.flush(tab);
      if (ready) sendWaiting();
      else waiting = [];
      // Said once more as the runtime stops, when nothing takes input any longer.
      if (options.isMounted()) options.dispatch({ type: "input-ready", ready });
    },
    onPlaced(scroller, top) {
      underPicture = scroller;
      const replayer = mirror.getReplayer();
      const at = replayer && replayScroller(replayer, scroller);
      if (at) scroll.matched(at.nodeId, at.read(), top);
    },
    onReleased: () => (underPicture = null),
    onFitted(scroller) {
      const replayer = mirror.getReplayer();
      const at = replayer && replayScroller(replayer, scroller);
      if (at) scroll.expectReplayScroll(at.nodeId, at.read().x, at.read().y);
    },
    typing: () => !hybridInput.idle(),
    typed() {
      const tab = activeTab();
      if (tab === null) return () => true;
      const last = sequencer.lastStamped(tab);
      return () => sequencer.lastStamped(tab) - sequencer.outstanding(tab) >= last;
    },
    calm,
    onFields: () => fieldListeners.forEach((listener) => listener()),
    onPasteFiles: uploadPastedFiles,
    beforePress({ x, y }) {
      // What is under the hand is looked for in the page as it is now.
      mirror.wake();
      hybridInput.flush();
      const at = replayAt(x, y);
      if (at !== null && opensList(at)) presentation.fields.stepAside();
      // A field that is pressed on the picture is not seen through it: the hidden one types there.
      return typingInPage(host) && at !== null && hybridInput.pressed(at);
    },
    onPaint: () => {
      paintedFrames++;
      pictureLatency.painted();
    },
  });
  /** The last control value sent per tab (a select, a number, a date), for 「重新同步」. */
  const lastValues = new Map<TabId, Extract<Up, { t: "value" }>>();
  const inputResync = createInputResync({
    valueFor: (tab) => lastValues.get(tab) ?? null,
    send: sendDomInput,
  });
  const inputLab: InputLabHandle = {
    stats: sequencer.stats,
    latency: () => latency.breakdown(),
    acks: [],
    settled: [],
    lastStamped: sequencer.lastStamped,
    outstanding: sequencer.outstanding,
    hybrid: {
      lab: hybridLab,
      model: hybridInput.model,
      local: hybridInput.local,
      idle: hybridInput.idle,
    },
    windows: [],
  };
  sequencer.subscribe((settled) => {
    if (settled.tab === activeTab()) hybridInput.settled(settled);
    if (!inputLabOn) return;
    // At a burst's final ack, does this replay's field hash as the page's?
    let localHash: string | undefined;
    const edit = settled.edit;
    if (settled.final && edit && edit.node >= 0 && edit.hash !== "") {
      const node = replayNode(edit.node);
      if (node !== null && mirror.getActiveTab() === settled.tab) {
        localHash = editHash(localFieldText(node as HTMLElement));
        sequencer.count(localHash === edit.hash ? "hashMatchAtFinal" : "hashMismatchAtFinal");
      }
    }
    inputLab.settled.push({
      ...settled,
      at: performance.now(),
      ...(localHash ? { localHash } : {}),
    });
    if (inputLab.settled.length > INPUT_LAB_LOG) inputLab.settled.shift();
  });
  if (inputLabOn)
    (window as Window & { __mirrorInputLab?: InputLabHandle }).__mirrorInputLab = inputLab;
  // Frame rates only mean something in the pixel view: elsewhere, do not redraw the page for them.
  let sampledFrames = false;
  let lastBreakdown: LatencyBreakdown | null = null;
  const frameRateTimer = setInterval(() => {
    const sample = options.pixelMode();
    if (sample)
      dispatch({ type: "frame-rates", rates: { ...gatewayFrames, display: paintedFrames } });
    else if (sampledFrames) dispatch({ type: "frame-rates", rates: null });
    sampledFrames = sample;
    paintedFrames = 0;
    if (inputLabOn) dispatch({ type: "input-lab", stats: sequencer.stats() });
    const breakdown = sample ? pictureLatency.breakdown() : latency.breakdown();
    if (breakdown !== lastBreakdown) dispatch({ type: "latency", breakdown });
    lastBreakdown = breakdown;
  }, 1_000);
  const resizeObserver = new ResizeObserver(presentation.resized);
  resizeObserver.observe(host);
  window.addEventListener("resize", presentation.resized);

  const runtime: MirrorRuntime = {
    get disposed() {
      return disposed;
    },
    get socket() {
      return socket;
    },
    send(message) {
      if (socket?.send(message) !== true && presentation.brieflyLost()) hold(message);
    },
    presentation,
    inputResync,
    uploads,
    selectFiles(tab, input) {
      if (uploads.waiting(tab)) return uploads.select(tab, input);
      const files = Array.from(input.files ?? []);
      input.value = "";
      if (presentation.isDriver()) void uploadFiles(tab, files);
    },
    abortUploadRequest: () => uploadRequest?.abort(),
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(frameRateTimer);
      controller.abort();
      downloads.dispose();
      socket?.close();
      socket = null;
      resizeObserver.disconnect();
      keyboardReveal.dispose();
      document.removeEventListener("input", revealOnInput, true);
      document.removeEventListener("keyup", revealOnInput, true);
      window.removeEventListener("resize", presentation.resized);
      options.voice()?.setSender(null);
      calm.dispose();
      presentation.dispose();
      hybridInput.dispose();
      if (replayAppliedFrame !== null) cancelAnimationFrame(replayAppliedFrame);
      clearTimeout(copyTimer);
      inputResync.dispose();
      resync.dispose();
      clipboard.dispose();
      uploads.dispose();
      uploadRequest?.abort();
      options.dispatch({ type: "upload", state: null });
      if (options.isMounted()) options.dispatch({ type: "pixel-available", available: true });
    },
  };
  options.onCreated(runtime);

  if (fixturePath !== null) {
    dispatch({ type: "active-tab", tab: FIXTURE_TAB });
    dispatch({ type: "connection", state: "open" });
    void replayFixture(fixturePath, mirror, controller.signal).catch((error: unknown) => {
      if (disposed) return;
      host.dataset.mirrorState = "error";
      host.textContent = error instanceof Error ? error.message : String(error);
    });
    return runtime;
  }

  const onHello = (message: Extract<Down, { t: "hello" }>) => {
    liveTree = message.caps?.includes(CAP_LIVE_TREE) ?? false;
    sequencer.resume(message.taken);
    presentation.handle(message);
    // What this page still holds, for a connection that has just begun.
    sendHeld(mirror.heldCursors());
    dispatch({ type: "build-stale", stale: isStale(message.build) });
    sessionId = message.sessionId;
    dispatch({ type: "hello", viewerId: message.viewerId, driver: message.role === "driver" });
    void apiRequest("GET /s/:sid/downloads", {
      params: { sid: message.sessionId },
      signal: controller.signal,
    })
      .then((entries) => {
        if (!disposed) downloads.listed(entries);
      })
      .catch(() => undefined);
  };
  const receive = (message: GatewayMessage) => {
    if (disposed) return;
    if ("serverTs" in message && message.serverTs !== undefined)
      clock.observeServerTime(message.serverTs);
    switch (message.t) {
      case "hello":
        onHello(message);
        break;
      case "snapshot":
      case "resync":
      case "caught-up":
      case "subtree":
      case "vid-cfg":
      case "px-areas":
      case "px-asked":
      case "px-scrolled":
      case "view-ok":
      case "rtc-sig":
      case "pong":
        presentation.handle(message);
        break;
      case "mode":
        presentation.handle(message);
        // The page that waits behind its picture is what is seen now.
        if (message.mode === "dom") socket?.read();
        break;
      case "delta":
        latency.received(message);
        presentation.handle(message);
        break;
      case "vid":
      case "px":
        presentation.handle(message);
        pictureLatency.received(message.tab);
        break;
      case "tabs": {
        presentation.handle(message);
        dispatch({ type: "tabs", tabs: message.tabs });
        const open = message.tabs.map(({ id }) => id);
        const shown = presentation.activeTab();
        if (shown !== null && open.includes(shown)) sequencer.keepTabs(open, shown);
        break;
      }
      case "tab-state":
        presentation.handle(message);
        dispatch({ type: "page-state", tab: message.tab, state: message.state });
        break;
      case "driver":
        presentation.handle(message);
        dispatch({ type: "driver", viewerId: message.viewerId });
        if (presentation.isDriver()) break;
        // Another viewer drives now: this one types nothing.
        hybridInput.flush();
        uploads.clear();
        uploadRequest?.abort();
        break;
      case "chrome":
        pageUrls.set(message.tab, message.url);
        dispatch({ type: "chrome", message });
        break;
      case "audio":
        options.voice()?.play(message.pcm);
        break;
      case "mic":
        options.voice()?.setMic(message.tab, message.on);
        break;
      case "input-ack":
        if (inputLabOn) {
          inputLab.acks.push(message);
          if (inputLab.acks.length > INPUT_LAB_LOG) inputLab.acks.shift();
        }
        sequencer.onAck(message);
        break;
      case "input-status":
        dispatch({
          type: "input-status",
          tab: message.tab,
          failed: message.failed,
          reason: message.reason,
        });
        inputResync.status(message.tab, message.failed);
        break;
      case "claude-panel":
        dispatch({ type: "claude-panel", failed: message.failed });
        break;
      case "cpa-oauth":
        dispatch({ type: "oauth", tab: message.tab, status: message.status });
        break;
      case "server-status":
        dispatch({ type: "server-status", value: message, now: Date.now() });
        break;
      case "px-capacity":
        dispatch({ type: "pixel-available", available: message.available });
        break;
      case "px-stats":
        gatewayFrames = {
          capture: message.captureFps,
          encode: message.encodeFps,
          drop: message.dropFps,
        };
        break;
      case "presence":
        dispatch({ type: "presence", viewers: message.viewers });
        break;
      case "clip":
        clipboard.write(message.text);
        break;
      case "download":
        downloads.updated(message);
        break;
      case "filepick":
        if (presentation.isDriver() && sessionId !== null) uploads.handlePick(message, sessionId);
        break;
      case "page-ask":
        dispatch({ type: "page-ask", message });
        break;
      case "page-ask-end":
        dispatch({ type: "page-ask-end", id: message.id });
        break;
      default:
        message satisfies never;
    }
  };

  socket = connectGateway(clientGatewayUrl(window.location.href, options.sid), receive, {
    visible: !document.hidden,
    phone,
    onHidden(hidden) {
      mirror.wake();
      mirror.hidden(hidden);
      if (!hidden) presentation.shown();
    },
    connectionKey: options.connectionKey,
    onRttSample(sample) {
      clock.observeRtt(sample);
      lastRtt = sample;
      dispatch({ type: "rtt", ms: sample });
    },
    onSpeedSample: (sample) => dispatch({ type: "speed", bps: sample }),
    resumeParam: presentation.resumeParam,
    pictureFirst: presentation.pictureFirst,
    readLater() {
      if (!presentation.busy()) return false;
      calm(() => socket?.read());
      return true;
    },
    inputParam: () => encodeResumeCursors(sequencer.cursors()),
    onStateChange(state, reconnected, away) {
      if (disposed) return;
      // The tries after a loss come and go too fast to be told apart.
      const shown = state === "connecting" && reconnected ? "closed" : state;
      connection = { type: "connection", state: shown, away };
      presentation.connectionChanged(state, reconnected, away);
      if (!presentation.brieflyLost()) dispatch(connection);
      if (state === "ended") {
        options.onEnded();
        return;
      }
      if (state === "unavailable") {
        options.onUnavailable();
        return;
      }
      if (state === "replaced") {
        runtime.dispose();
        options.dispatch({ type: "reset", connection: "replaced" });
        options.onReplaced();
        return;
      }
    },
    onProtocolError(error) {
      // Not a replay failure: a garbled delta shows up as a sequence gap, which recovers
      // on its own. Asking for a snapshot here only turned build skew into resync storms.
      if (!disposed) console.warn("mirror: undecodable gateway message", error);
    },
  });
  options.voice()?.setSender((message) => socket?.send(message));
  return runtime;
}
