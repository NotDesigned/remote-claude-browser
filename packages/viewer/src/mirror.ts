/**
 * Sandboxed rrweb mirror and stream-order state machine.
 *
 * The viewer never repairs a divergent document. Any gap or replay failure discards the entire
 * Replayer (including its iframe) when a fresh snapshot is ready (D10). The last known-good
 * iframe remains visible during recovery and is atomically replaced, so recovery never exposes
 * a white/status-only interval.
 *
 * mirror-sync.ts decides what each message does to the stream state (and documents it),
 * mirror-replayer.ts builds and destroys Replayer generations, and mirror-parking.ts keeps the
 * pages of tabs left behind. This file holds the state and carries out the decisions.
 */
import type { Replayer } from "@rrweb/replay";
import {
  EventType,
  IncrementalSource,
  type Down,
  type eventWithTime,
  type ResumeCursor,
  type TabId,
} from "@mirror/protocol";
import { createServerClock, type ServerClock } from "./clock";
import type { EventPipeline } from "./pipeline";
import {
  createRebuildRestoreHooks,
  type RebuildRestoreHooks,
  type RebuildRestorePoint,
} from "./rebuild-restore";
import { createParkedPages } from "./mirror-parking";
import { patchEditable } from "./editable-patch";
import { deepActiveElement } from "./input/keys";
import {
  buildLive,
  destroyLive as destroyGeneration,
  disposeRtc as disposeLane,
  isCanvasMutation,
  restoreContext,
  type LiveRtc,
  type LiveState,
  type MirrorRtcOptions,
} from "./mirror-replayer";
import {
  catchUpAnswered,
  caughtUp,
  planDelta,
  resyncDecision,
  snapshotDecision,
  type SyncState,
} from "./mirror-sync";

/** How long the page in view waits for the snapshot of the tab that is replacing it. */
const TAB_SWITCH_WAIT_MS = 1_500;
/**
 * How long a reconnect that did not resume waits for the snapshot its join payload carries. A hub
 * with none cached asks the page itself, which normally answers well within this.
 */
export const RECONNECT_SNAPSHOT_WAIT_MS = 5_000;
/**
 * How long a snapshot asked for, or announced, may take before it is asked for again: the request
 * can be lost (a socket that was connecting), and so can the gateway's answer.
 */
export const SNAPSHOT_OVERDUE_MS = 10_000;
/** How long an editor's catch-up may take before the page is rebuilt instead. */
export const EDITABLE_PATCH_WAIT_MS = 5_000;
/** While the person is still typing, the editor is caught up this much later, this many times. */
export const EDITABLE_PATCH_RETRY_MS = 700;
const EDITABLE_PATCH_RETRIES = 8;
/** The replay's own marker: the live replay has applied everything the catch-up covers. */
const EDITABLE_PATCH_MARK = "mirror:editable-patch";
/** The replay's own marker for Mirror.mark: the Replayer has played everything given before it. */
const APPLIED_MARK = "mirror:applied";

type Snapshot = Extract<Down, { t: "snapshot" }>;
type Delta = Extract<Down, { t: "delta" }>;
type Subtree = Extract<Down, { t: "subtree" }>;

export interface Mirror {
  handle(msg: Down): void;
  recover(reason: string): void;
  /**
   * The focused editor of the replay went apart from the page's: bring just that editor back in
   * step (editable-patch.ts), keeping focus, caret and keyboard. Without such an editor, or when
   * that cannot be done, the page is recovered as `recover` does (with hybrid input, once the
   * person pauses typing).
   * @param nodeId The editing host to catch up, focused here or not (default: the focused one).
   *   One that is gone from the page in view, with no editor focused instead, needs nothing.
   */
  reconcileEditable(reason: string, nodeId?: number): void;
  connectionLost(): void;
  /** `resumed`: the gateway continued this replay from its cursor, so no snapshot is needed. */
  connectionRestored(resumed?: boolean): void;
  /** Where the live replay stands, for resuming after a reconnect; null when it must rebuild. */
  resumeCursor(): ResumeCursor | null;
  /** Every replay this page still holds, shown or parked (a `held` message lists them). */
  heldCursors(): ResumeCursor[];
  selectTab(tab: TabId): void;
  getActiveTab(): TabId | null;
  getIframe(): HTMLIFrameElement | null;
  getReplayer(): Replayer | null;
  observeRtt(rttMs: number): void;
  /** Recompute how the remote viewport fits after the viewer changes size. */
  refreshViewportLayout(): void;
  /** Lets go of hidden pages of tabs that no longer exist. */
  keepTabs(tabs: readonly TabId[]): void;
  /**
   * Puts a marker after everything the tab's live replay has been given; `played` is called with
   * true when the Replayer plays it, or false when that Replayer is set aside first. False when
   * the tab has no live replay.
   */
  mark(tab: TabId, played: (played: boolean) => void): boolean;
  /** Tear down the Replayer and its iframe. */
  teardown(): void;
}

export interface MirrorOpts {
  container: HTMLElement;
  pipeline: EventPipeline;
  requestResync(tab: TabId, reason: string): void;
  now?: () => number;
  clock?: ServerClock;
  /** Shared with the typing echo (pipeline/echo.ts), so its pending edits survive a rebuild. */
  restoreHooks?: RebuildRestoreHooks;
  /** The input listeners live inside this Replayer's iframe: attached again to each new one. */
  attachInteraction?(tab: TabId, replayer: Replayer): () => void;
  /** Sees each Replayer from before its snapshot is cast until it is destroyed. */
  watchReplayer?(tab: TabId, replayer: Replayer): () => void;
  onSnapshotApplied?(snapshot: Snapshot): void;
  /** The page in view reported a new viewport size between snapshots. */
  onViewportResized?(tab: TabId, size: { w: number; h: number }): void;
  /**
   * Asks the gateway for this page alone to be caught up (an editor's catch-up); false when it
   * could not be sent. Without it, requestResync is used. `node` is the editor: a gateway with
   * the live tree answers with just its subtree.
   */
  requestCatchUp?(tab: TabId, reason: string, node?: number): boolean;
  /** The replays this page holds changed (heldCursors): sent at once, before anything else. */
  onHeldChange?(cursors: ResumeCursor[]): void;
  /** The person typed so recently that the editor's text is still on its way to the page. */
  editableBusy?(): boolean;
  /**
   * Busy editors wait for their catch-up as long as they are busy, instead of the replay being
   * rebuilt after a few tries (hybrid input: the person's edits are all sent as keys, and the
   * replay's field must not be taken away from under them).
   */
  editablePatchPatient?(): boolean;
  /** An editor was brought back in step in place: what held it apart is settled. */
  onEditablePatched?(): void;
  /**
   * The live replay of `tab` has been given its stream up to `nextSeq - 1` of `epoch` (a delta
   * applied, or a snapshot shown); input acks wait for this (input/input-seq.ts).
   */
  onApplied?(tab: TabId, epoch: number, nextSeq: number): void;
  /** Report the buffer actually installed in this Replayer, rather than a future target. */
  onBufferApplied?(bufferMs: number): void;
  /** WebRTC is created and destroyed with each Replayer generation. */
  rtc?: MirrorRtcOptions;
  /** How many tabs left behind stay built, hidden, so that returning to them is immediate. */
  parkedTabs?: number;
}

export function createMirror(opts: MirrorOpts): Mirror {
  const now = opts.now ?? Date.now;
  const clock = opts.clock ?? createServerClock({ now });
  const restoreHooks = opts.restoreHooks ?? createRebuildRestoreHooks();
  /** The stream state (see mirror-sync.ts) and the page in view. */
  const sync: SyncState = {
    activeTab: null,
    snapshotPending: false,
    catchUp: null,
  };
  let state: LiveState | null = null;
  let switchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Asks for a snapshot if a reconnect's join payload brought none. */
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Asks again for a snapshot that is pending for too long. */
  let overdueTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingRestore: RebuildRestorePoint | null = null;
  /** An editor waiting for its catch-up (reconcileEditable). */
  let editablePatch: {
    tab: TabId;
    nodeId: number;
    reason: string;
    timer: ReturnType<typeof setTimeout>;
    retries: number;
    /** Asked for again while this one was on its way: the page changed since it was taken. */
    again?: boolean;
  } | null = null;
  let editablePatchMarks = 0;
  /** The editor of the page in view last caught up (reconcileEditable). */
  let lastEditor: { live: LiveState; nodeId: number } | null = null;
  /** A rebuild for an editor, waiting for the person to pause (rebuildForEditor). */
  let editorRebuild: ReturnType<typeof setTimeout> | null = null;
  let viewerId: string | null = null;
  let isDriver = true;
  let viewportLimit: Extract<Down, { t: "hello" }>["viewportLimit"];

  const disposeRtc = (tab: TabId, rtc: LiveRtc | null) => disposeLane(opts.rtc, tab, rtc);
  /** Markers not yet played, by the replay they are in (see Mirror.mark). */
  const marks = new Map<LiveState, Map<number, (played: boolean) => void>>();
  let appliedMarks = 0;
  /** The timestamp of the last event each replay was given, for markers that follow it. */
  const lastTimestamp = new WeakMap<LiveState, number>();
  const abandonMarks = (live: LiveState) => {
    const pending = marks.get(live);
    if (pending === undefined) return;
    marks.delete(live);
    for (const played of pending.values()) played(false);
  };
  const destroyLive = (live: LiveState) => {
    abandonMarks(live);
    destroyGeneration(opts.rtc, live);
  };
  const heldCursors = (): ResumeCursor[] => {
    const held = parked.cursors();
    if (state !== null && !state.needsSnapshot && !held.some((cursor) => cursor.tab === state!.tab))
      held.push({ tab: state.tab, epoch: state.epoch, nextSeq: state.nextSeq });
    return held;
  };
  const notifyHeld = () => opts.onHeldChange?.(heldCursors());
  const parked = createParkedPages(opts.parkedTabs ?? 0, destroyLive, () => notifyHeld());

  const applyViewportLayout = () => {
    const live = state;
    if (live === null) return;
    live.mount.dataset.viewportRole = isDriver ? "driver" : "follower";
    opts.container.dataset.viewportRole = isDriver ? "driver" : "follower";
    const viewport = live.viewport;
    const { clientWidth, clientHeight } = opts.container;
    const fitted =
      !isDriver ||
      (viewportLimit && (clientWidth > viewportLimit.width || clientHeight > viewportLimit.height));
    if (viewport === null || !fitted) {
      delete live.mount.dataset.fit;
      live.mount.style.width = "";
      live.mount.style.height = "";
      live.mount.style.transform = "";
      return;
    }
    const scale = fitViewportScale(viewport.w, viewport.h, clientWidth, clientHeight);
    live.mount.dataset.fit = "true";
    live.mount.style.width = `${viewport.w}px`;
    live.mount.style.height = `${viewport.h}px`;
    live.mount.style.transform = `scale(${scale})`;
  };

  const captureInteraction = (live: LiveState | null = state) => {
    if (live !== null)
      pendingRestore = restoreHooks.capture(live.replayer.iframe, restoreContext(live.replayer));
  };

  /** Clears the visible surface, and only that: hidden pages have to stay where they are. */
  const clearForeground = (keep?: Element) => {
    const hidden = parked.stages();
    for (const child of [...opts.container.children]) {
      if (child !== keep && !hidden.has(child)) child.remove();
    }
  };

  const renderStatus = (message: string) => {
    clearForeground();
    opts.container.dataset.mirrorState = "waiting";
    const status = opts.container.ownerDocument.createElement("p");
    status.className = "mirror-status";
    status.setAttribute("role", "status");
    status.textContent = message;
    opts.container.appendChild(status);
  };

  const discard = (message: string, preserveInteraction = false) => {
    const oldState = state;
    if (preserveInteraction) captureInteraction(oldState);
    state = null;
    opts.pipeline.reset();
    if (oldState !== null) destroyLive(oldState);
    renderStatus(message);
  };

  /** Parks a page that can be kept: its WebRTC lane and listeners end with the view. */
  const park = (live: LiveState) => {
    abandonMarks(live);
    const rtc = live.rtc;
    live.rtc = null;
    disposeRtc(live.tab, rtc);
    live.detachInteraction();
    live.detachInteraction = () => {};
    parked.park(live);
  };

  /** Takes the page in view off the screen, keeping it if it can be kept. */
  const setAside = (message: string) => {
    const live = state;
    if (live === null || !parked.canPark(live)) {
      discard(message);
      return;
    }
    state = null;
    opts.pipeline.reset();
    park(live);
    renderStatus(message);
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  };

  const clearSwitchTimer = () => {
    if (switchTimer !== null) clearTimeout(switchTimer);
    switchTimer = null;
  };

  const endTabSwitch = () => {
    clearSwitchTimer();
    sync.catchUp = null;
    delete opts.container.dataset.switching;
    if (state !== null) state.stage.inert = state.needsSnapshot;
  };

  /** The page is shown at once, but input waits for the gateway to say what it has missed. */
  const awaitCatchUp = (tab: TabId) => {
    sync.catchUp = "waiting";
    if (state !== null) state.stage.inert = true;
    switchTimer = setTimeout(() => {
      switchTimer = null;
      if (sync.catchUp !== "waiting") return;
      sync.catchUp = null;
      requestFreshSnapshot(tab, "tab selected");
    }, TAB_SWITCH_WAIT_MS);
  };

  const clearOverdueTimer = () => {
    if (overdueTimer !== null) clearTimeout(overdueTimer);
    overdueTimer = null;
  };

  const armOverdueTimer = () => {
    clearOverdueTimer();
    overdueTimer = setTimeout(() => {
      overdueTimer = null;
      const tab = sync.activeTab;
      if (!sync.snapshotPending || tab === null) return;
      // Still pending: the request or its answer was lost. Without this the page would wait, inert
      // and ignoring every delta, until the connection itself was lost.
      opts.requestResync(tab, "snapshot overdue");
      armOverdueTimer();
    }, SNAPSHOT_OVERDUE_MS);
  };

  const setSnapshotPending = (pending: boolean) => {
    const was = sync.snapshotPending;
    sync.snapshotPending = pending;
    if (pending) opts.container.dataset.resyncPending = "true";
    else delete opts.container.dataset.resyncPending;
    if (!pending) clearOverdueTimer();
    else if (!was) armOverdueTimer();
  };

  const awaitSnapshot = (tab: TabId) => {
    if (state?.tab === tab) {
      state.needsSnapshot = true;
      state.stage.inert = true;
    }
    setSnapshotPending(true);
  };

  const requestFreshSnapshot = (tab: TabId, reason: string) => {
    if (sync.snapshotPending) return;
    awaitSnapshot(tab);
    opts.requestResync(tab, reason);
  };

  const commitSnapshot = (live: LiveState, message: Snapshot) => {
    live.viewport = extractSnapshotViewport(message) ?? live.viewport;
    live.stage.inert = false;
    setSnapshotPending(false);
    opts.container.dataset.mirrorState = "live";
    applyViewportLayout();
    opts.onSnapshotApplied?.(message);
    lastTimestamp.set(
      live,
      Math.max(lastTimestamp.get(live) ?? 0, message.data.at(-1)?.timestamp ?? 0),
    );
    opts.onApplied?.(live.tab, live.epoch, live.nextSeq);
  };

  const addEvent = (live: LiveState, event: eventWithTime): boolean => {
    if (isCanvasMutation(event)) {
      void live.canvas.apply(event);
      return true;
    }
    try {
      const processed = opts.pipeline.run(event, { tab: live.tab, nowMs: now() });
      if (processed !== null) live.replayer.addEvent(processed);
      lastTimestamp.set(live, Math.max(lastTimestamp.get(live) ?? 0, event.timestamp));
      return true;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      requestFreshSnapshot(live.tab, `replayer.addEvent: ${detail}`);
      return false;
    }
  };

  const rebuild = (message: Snapshot) => {
    // scripts/perf-load.mjs reads these from the page's performance timeline.
    const rebuildStart = performance.now();
    cancelEditablePatch();
    cancelEditorRebuild();
    lastEditor = null;
    endTabSwitch();
    if (message.reason === "nav" || (state !== null && state.tab !== message.tab)) {
      pendingRestore = null;
    } else captureInteraction();
    const restorePoint = pendingRestore;
    const viewport = state?.tab === message.tab ? state.viewport : null;
    pendingRestore = null;
    // The teardown and replacement happen in one synchronous websocket task. Browsers cannot
    // paint or run the chaos sampler between these operations, so the last good frame remains on
    // screen until this task commits the new iframe without overlapping two rrweb instances.
    if (state !== null && state.tab !== message.tab) setAside("Building the mirror…");
    else discard("Building the mirror…");
    parked.drop(message.tab);
    sync.activeTab = message.tab;
    const stage = opts.container.ownerDocument.createElement("div");
    stage.className = "mirror-stage";
    const mount = opts.container.ownerDocument.createElement("div");
    mount.className = "mirror-replayer";
    stage.appendChild(mount);
    clearForeground();
    opts.container.appendChild(stage);
    opts.container.dataset.mirrorState = "building";

    const built = buildLive({
      message,
      stage,
      mount,
      viewport,
      document: opts.container.ownerDocument,
      pipeline: opts.pipeline,
      clock,
      now,
      rtc: opts.rtc,
      restoreHooks,
      restorePoint,
      onRestoreUnused: (point) => {
        pendingRestore = point;
      },
      onBufferApplied: opts.onBufferApplied,
      ...(opts.watchReplayer === undefined
        ? {}
        : { watchReplayer: (replayer: Replayer) => opts.watchReplayer!(message.tab, replayer) }),
    });
    if (!built.ok) {
      renderStatus("Mirror recovery requested…");
      setSnapshotPending(false);
      requestFreshSnapshot(message.tab, `snapshot replay: ${built.detail}`);
      return;
    }
    state = built.live;
    state.detachInteraction = opts.attachInteraction?.(message.tab, state.replayer) ?? (() => {});
    commitSnapshot(state, message);
    performance.measure("mirror-rebuild", { start: rebuildStart, detail: message.tab });
  };

  const applyDelta = (message: Delta) => {
    const { plan, catchUp } = planDelta(sync, state, message);
    sync.catchUp = catchUp;
    switch (plan.kind) {
      case "ignore":
        return;
      case "resync-unshown":
        if (sync.activeTab === null) sync.activeTab = message.tab;
        requestFreshSnapshot(message.tab, plan.reason);
        return;
      case "resync":
        requestFreshSnapshot(message.tab, plan.reason);
        return;
      case "apply": {
        const live = state!;
        for (const event of plan.data) {
          if (!addEvent(live, event)) return;
          const size = viewportResize(event);
          if (size !== null && state === live) {
            // The replay resizes its frame; the fit and the size agreement follow it.
            live.viewport = size;
            applyViewportLayout();
            opts.onViewportResized?.(live.tab, size);
          }
        }
        live.nextSeq = plan.seq + plan.data.length;
        opts.onApplied?.(live.tab, live.epoch, live.nextSeq);
      }
    }
  };

  const cancelEditablePatch = () => {
    if (editablePatch !== null) clearTimeout(editablePatch.timer);
    editablePatch = null;
  };

  const cancelEditorRebuild = () => {
    if (editorRebuild !== null) clearTimeout(editorRebuild);
    editorRebuild = null;
  };

  /**
   * The page in view is rebuilt for an editor that could not be brought back in step in place,
   * but not while the person is typing with hybrid input: the field, its caret and the keyboard
   * would go from under them. It waits until they pause (their input acknowledged).
   */
  const rebuildForEditor = (tab: TabId, reason: string) => {
    if (editorRebuild !== null) return;
    if (opts.editablePatchPatient?.() !== true || opts.editableBusy?.() !== true) {
      requestFreshSnapshot(tab, reason);
      return;
    }
    const live = state;
    editorRebuild = setTimeout(() => {
      editorRebuild = null;
      if (state === live && sync.activeTab === tab) rebuildForEditor(tab, reason);
    }, EDITABLE_PATCH_RETRY_MS);
  };

  /** The editing host around the replay's focused element, with its rrweb id. */
  const focusedEditor = (live: LiveState): { host: HTMLElement; nodeId: number } | null => {
    const document = live.replayer.iframe.contentDocument;
    let host = document === null ? null : (deepActiveElement(document) as HTMLElement | null);
    if (host === null || host.isContentEditable !== true) return null;
    while ((host.parentElement as HTMLElement | null)?.isContentEditable === true)
      host = host.parentElement!;
    const nodeId = live.replayer.getMirror().getId(host);
    return nodeId < 0 ? null : { host, nodeId };
  };

  /** The editing host by its recorder id, if it is one in the live replay. */
  const editorById = (
    live: LiveState,
    nodeId: number,
  ): { host: HTMLElement; nodeId: number } | null => {
    const node = live.replayer.getMirror().getNode(nodeId) as HTMLElement | null;
    if (
      node === null ||
      node.nodeType !== 1 ||
      node.isContentEditable !== true ||
      !node.isConnected
    )
      return null;
    return { host: node, nodeId };
  };

  const reconcileEditable = (reason: string, retries = 0, target?: number) => {
    const tab = sync.activeTab;
    const live =
      state !== null &&
      tab !== null &&
      state.tab === tab &&
      !state.needsSnapshot &&
      !sync.snapshotPending &&
      sync.catchUp === null
        ? state
        : null;
    // With hybrid input, the editor last caught up stands in for a focused one: a press on the
    // page's send button takes the replay's focus off it, and its catch-up is still that editor's.
    const last =
      target === undefined && opts.editablePatchPatient?.() === true && lastEditor?.live === live
        ? lastEditor.nodeId
        : undefined;
    const editor =
      live === null
        ? null
        : target !== undefined
          ? (editorById(live, target) ?? focusedEditor(live))
          : (focusedEditor(live) ?? (last === undefined ? null : editorById(live, last)));
    if (editor === null || tab === null || live === null) {
      // The editor is no longer in the page in view, and none has focus: the page removed it (a
      // composer mounted anew on sending), and nothing is left to bring back in step.
      if (live !== null && (target !== undefined || last !== undefined)) return;
      cancelEditablePatch();
      if (sync.activeTab !== null) requestFreshSnapshot(sync.activeTab, reason);
      return;
    }
    lastEditor = { live, nodeId: editor.nodeId };
    if (editablePatch !== null) {
      // The one on its way may predate what made this one necessary: another follows it.
      editablePatch.again = true;
      return;
    }
    // Answered for this page alone: with the live tree, the editor's own subtree, otherwise the
    // cached snapshot and the deltas since.
    if (opts.requestCatchUp?.(tab, reason, editor.nodeId) === false) {
      requestFreshSnapshot(tab, reason);
      return;
    }
    if (opts.requestCatchUp === undefined) opts.requestResync(tab, reason);
    editablePatch = {
      tab,
      nodeId: editor.nodeId,
      reason,
      retries,
      timer: setTimeout(() => {
        editablePatch = null;
        rebuildForEditor(tab, `${reason}: no catch-up`);
      }, EDITABLE_PATCH_WAIT_MS),
    };
  };

  /**
   * A snapshot or subtree is the waiting editor's catch-up when it is for that tab and the page in
   * view, in the same epoch, and no other catch-up or snapshot is under way.
   */
  const editablePatchFits = (message: Snapshot | Subtree): boolean =>
    editablePatch !== null &&
    editablePatch.tab === message.tab &&
    state?.tab === message.tab &&
    state.epoch === message.epoch &&
    !state.needsSnapshot &&
    !sync.snapshotPending &&
    sync.catchUp === null;

  /**
   * The catch-up for an editor: once the live replay has applied every event the catch-up covers,
   * the editor's content is taken from it. The rest of the page is the same in both.
   */
  const applyEditablePatch = (message: Snapshot | Subtree) => {
    const live = state!;
    const pending = editablePatch!;
    cancelEditablePatch();
    // The page in view has applied exactly what the catch-up covers, or it is not comparable.
    if (message.seq !== live.nextSeq - 1) {
      if (message.t === "snapshot") rebuild(message);
      else requestFreshSnapshot(pending.tab, `${pending.reason}: subtree out of step`);
      return;
    }
    const lastTs = message.data.at(-1)?.timestamp ?? 0;
    const replayer = live.replayer;
    const marker = {
      type: EventType.Custom,
      timestamp: lastTs,
      data: { tag: EDITABLE_PATCH_MARK, payload: ++editablePatchMarks },
    } as eventWithTime;
    const mark = editablePatchMarks;
    const onMark = (event: eventWithTime) => {
      if (event.type !== EventType.Custom || event.data.payload !== mark) return;
      replayer.off("custom-event", onMark as never);
      if (state !== live || sync.activeTab !== pending.tab) return;
      if (opts.editableBusy?.() === true) {
        // Text typed since is not in the catch-up: taking it now would take those keys away.
        if (pending.retries >= EDITABLE_PATCH_RETRIES && opts.editablePatchPatient?.() !== true) {
          requestFreshSnapshot(pending.tab, pending.reason);
          return;
        }
        setTimeout(() => {
          if (state === live)
            reconcileEditable(pending.reason, pending.retries + 1, pending.nodeId);
        }, EDITABLE_PATCH_RETRY_MS);
        return;
      }
      const patched = patchEditable({
        replayer,
        nodeId: pending.nodeId,
        events: message.data,
        host: opts.container,
      });
      if (patched) opts.onEditablePatched?.();
      else rebuildForEditor(pending.tab, `${pending.reason}: editor not patched`);
      if (patched && pending.again === true && state === live)
        reconcileEditable(pending.reason, 0, pending.nodeId);
    };
    replayer.on("custom-event", onMark as never);
    replayer.addEvent(marker);
  };

  const selectTab = (tab: TabId) => {
    if (tab === sync.activeTab) return;
    cancelEditablePatch();
    sync.activeTab = tab;
    pendingRestore = null;
    setSnapshotPending(false);
    endTabSwitch();
    // Picture mode clears the shared surface, and an iframe does not survive leaving the page.
    if (parked.peek(tab)?.stage.isConnected === false) parked.drop(tab);
    const saved = parked.take(tab);
    if (saved !== undefined) {
      const leaving = state;
      state = saved;
      opts.pipeline.reset();
      if (leaving !== null) {
        if (parked.canPark(leaving)) park(leaving);
        else destroyLive(leaving);
      }
      clearForeground(saved.stage);
      delete saved.stage.dataset.parked;
      saved.detachInteraction = opts.attachInteraction?.(tab, saved.replayer) ?? (() => {});
      opts.container.dataset.mirrorState = "live";
      applyViewportLayout();
      awaitCatchUp(tab);
      return;
    }
    if (state?.tab === tab) {
      if (parked.canPark(state)) awaitCatchUp(tab);
      return;
    }
    // The gateway answers an activated tab with its snapshot, and the page in view stays until
    // that replaces it. It can no longer be used, as input would reach the tab being left.
    if (state === null) renderStatus("Switching tabs…");
    else {
      const rtc = state.rtc;
      state.rtc = null;
      disposeRtc(state.tab, rtc);
      state.stage.inert = true;
      opts.container.dataset.switching = "true";
    }
    switchTimer = setTimeout(() => {
      switchTimer = null;
      delete opts.container.dataset.switching;
      if (sync.activeTab !== tab || state?.tab === tab) return;
      setAside("Switching tabs…");
      // Already set when the gateway has answered and its snapshot is on the way.
      requestFreshSnapshot(tab, "tab selected");
    }, TAB_SWITCH_WAIT_MS);
  };

  /** A `caught-up` (live tree): the tail the page lacked came just before it. */
  const handleCaughtUp = (message: Extract<Down, { t: "caught-up" }>) => {
    switch (caughtUp(sync, state, message)) {
      case "resume": {
        const live = state!;
        // As a confirming snapshot would: the page in view is current, and takes input again.
        endTabSwitch();
        setSnapshotPending(false);
        opts.container.dataset.mirrorState = "live";
        applyViewportLayout();
        opts.onApplied?.(live.tab, live.epoch, live.nextSeq);
        notifyHeld();
        break;
      }
      case "rebuild-request":
        endTabSwitch();
        requestFreshSnapshot(message.tab, "caught-up out of step");
        break;
    }
  };

  renderStatus("Waiting for a snapshot…");

  return {
    handle(msg) {
      const serverTs = (msg as Down & { serverTs?: unknown }).serverTs;
      if (typeof serverTs === "number") clock.observeServerTime(serverTs, now());
      switch (msg.t) {
        case "hello":
          viewerId = msg.viewerId;
          isDriver = msg.role === "driver";
          viewportLimit = msg.viewportLimit;
          applyViewportLayout();
          break;
        case "driver":
          isDriver = viewerId !== null && msg.viewerId === viewerId;
          applyViewportLayout();
          break;
        case "snapshot":
          if (editablePatch !== null && editablePatch.tab === msg.tab) {
            if (editablePatchFits(msg)) {
              applyEditablePatch(msg);
              break;
            }
            cancelEditablePatch();
          }
          switch (snapshotDecision(sync, state, msg)) {
            case "confirm":
              clearSwitchTimer();
              sync.catchUp = "snapshot";
              commitSnapshot(state!, msg);
              break;
            case "rebuild":
              rebuild(msg);
              break;
          }
          break;
        case "delta":
          applyDelta(msg);
          break;
        case "caught-up":
          // An editor's catch-up answered without its subtree: the page has removed that editor
          // (a composer mounted anew on sending), and the deltas just before this remove it here
          // too. Nothing is left to bring back in step.
          if (editablePatch !== null && editablePatch.tab === msg.tab) cancelEditablePatch();
          handleCaughtUp(msg);
          break;
        case "subtree":
          // The editor's catch-up from the gateway's live tree: patched in place, as from a snapshot.
          if (editablePatchFits(msg)) applyEditablePatch(msg);
          break;
        case "resync":
          // An editor's catch-up opens with this: the page in view stays as it is, usable.
          if (editablePatch !== null && editablePatch.tab === msg.tab && state?.tab === msg.tab)
            break;
          switch (resyncDecision(sync, state, msg.tab)) {
            case "catch-up-answered": {
              sync.catchUp = catchUpAnswered(sync.catchUp);
              // A hub with no snapshot cached answers with the resync alone, and its snapshot
              // follows when the page sends one. The page stays inert until a snapshot confirms
              // it: if none comes, ask for one rather than leave it so.
              clearSwitchTimer();
              const tab = msg.tab;
              switchTimer = setTimeout(() => {
                switchTimer = null;
                if (sync.catchUp !== "answered" || sync.activeTab !== tab) return;
                sync.catchUp = null;
                requestFreshSnapshot(tab, "catch-up without snapshot");
              }, RECONNECT_SNAPSHOT_WAIT_MS);
              break;
            }
            case "await-snapshot":
              sync.activeTab = msg.tab;
              awaitSnapshot(msg.tab);
              break;
          }
          break;
        case "rtc-sig": {
          const live = state;
          if (
            live !== null &&
            live.tab === msg.tab &&
            live.rtc !== null &&
            live.rtc.lane === msg.lane
          ) {
            live.rtc.controller.receive(msg.payload);
          }
          break;
        }
      }
    },
    recover(reason) {
      cancelEditablePatch();
      if (sync.activeTab !== null) requestFreshSnapshot(sync.activeTab, reason);
    },
    reconcileEditable: (reason, nodeId) => reconcileEditable(reason, 0, nodeId),
    connectionLost() {
      cancelEditablePatch();
      clearReconnectTimer();
      parked.dropAll();
      endTabSwitch();
      // Plain pages keep their unused media discovery plugin when DOM replay resumes. A lane
      // that asked for media must rebuild: its disposed plugin cannot negotiate again.
      if (state?.rtc?.hasMediaRequests()) {
        const rtc = state.rtc;
        state.rtc = null;
        state.needsSnapshot = true;
        state.stage.inert = true;
        disposeRtc(state.tab, rtc);
      }
      if (state === null) renderStatus("Connection lost. Reconnecting…");
      else opts.container.dataset.connectionStale = "true";
      setSnapshotPending(false);
    },
    connectionRestored(resumed = false) {
      delete opts.container.dataset.connectionStale;
      clearReconnectTimer();
      const tab = sync.activeTab;
      if (tab === null) return;
      if (resumed) {
        // A request made while the socket was connecting was lost with it.
        if (sync.snapshotPending) {
          opts.requestResync(tab, "ws reconnect");
          return;
        }
        if (state?.tab === tab && !state.needsSnapshot) return;
        // Resumed by a gateway that sends no snapshot, but this page cannot continue.
        requestFreshSnapshot(tab, "ws reconnect");
        return;
      }
      // A connection that did not resume opens with the tab's resync and cached snapshot, so
      // asking for another would only rebuild the page twice. Ask only if none comes.
      awaitSnapshot(tab);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (sync.snapshotPending && sync.activeTab === tab) opts.requestResync(tab, "ws reconnect");
      }, RECONNECT_SNAPSHOT_WAIT_MS);
    },
    resumeCursor() {
      if (state === null || state.needsSnapshot || state.tab !== sync.activeTab) return null;
      return { tab: state.tab, epoch: state.epoch, nextSeq: state.nextSeq };
    },
    heldCursors,
    selectTab(tab) {
      selectTab(tab);
      // Before the activation this page sends next: the gateway then sends only what is missing.
      notifyHeld();
    },
    getActiveTab: () => sync.activeTab,
    getIframe: () => state?.replayer.iframe ?? null,
    getReplayer: () => state?.replayer ?? null,
    observeRtt: (rttMs) => clock.observeRtt(rttMs),
    refreshViewportLayout: applyViewportLayout,
    keepTabs: (tabs) => parked.keep(tabs),
    mark(tab, played) {
      const live = state;
      if (live === null || live.tab !== tab || sync.activeTab !== tab) return false;
      const id = ++appliedMarks;
      let pending = marks.get(live);
      if (pending === undefined) {
        pending = new Map();
        marks.set(live, pending);
        const replayer = live.replayer;
        const onMark = (event: eventWithTime) => {
          if (event.type !== EventType.Custom || event.data.tag !== APPLIED_MARK) return;
          const callback = pending!.get(event.data.payload as number);
          if (callback === undefined) return;
          pending!.delete(event.data.payload as number);
          callback(true);
        };
        replayer.on("custom-event", onMark as never);
      }
      pending.set(id, played);
      try {
        live.replayer.addEvent({
          type: EventType.Custom,
          timestamp: lastTimestamp.get(live) ?? 0,
          data: { tag: APPLIED_MARK, payload: id },
        } as eventWithTime);
      } catch {
        pending.delete(id);
        return false;
      }
      return true;
    },
    teardown() {
      cancelEditablePatch();
      cancelEditorRebuild();
      lastEditor = null;
      clearReconnectTimer();
      clearOverdueTimer();
      endTabSwitch();
      parked.dropAll();
      pendingRestore = null;
      discard("Mirror stopped.");
      setSnapshotPending(false);
      delete opts.container.dataset.connectionStale;
      sync.activeTab = null;
    },
  };
}

export function fitViewportScale(
  viewportWidth: number,
  viewportHeight: number,
  availableWidth: number,
  availableHeight: number,
): number {
  if (viewportWidth <= 0 || viewportHeight <= 0 || availableWidth <= 0 || availableHeight <= 0) {
    return 1;
  }
  return Math.min(availableWidth / viewportWidth, availableHeight / viewportHeight);
}

/** The new size an incremental ViewportResize event reports, if it is one. */
export function viewportResize(event: eventWithTime): { w: number; h: number } | null {
  if (event.type !== EventType.IncrementalSnapshot) return null;
  const data = event.data as { source: number; width?: number; height?: number };
  if (data.source !== IncrementalSource.ViewportResize) return null;
  const w = Number(data.width);
  const h = Number(data.height);
  return w > 0 && h > 0 ? { w, h } : null;
}

export function extractSnapshotViewport(
  snapshot: Pick<Snapshot, "data">,
): { w: number; h: number } | null {
  for (const event of snapshot.data) {
    if (event.type !== EventType.Meta) continue;
    if (event.data.width > 0 && event.data.height > 0) {
      return { w: event.data.width, h: event.data.height };
    }
  }
  return null;
}
