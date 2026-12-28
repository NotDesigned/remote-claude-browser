/**
 * Sandboxed rrweb mirror and stream-order state machine.
 *
 * The viewer never repairs a divergent document. Any gap or replay failure discards the entire
 * Replayer (including its iframe) when a fresh snapshot is ready (D10). The last known-good
 * iframe remains visible during recovery and is atomically replaced, so recovery never exposes
 * a white/status-only interval.
 *
 * mirror-sync.ts decides what each message does to the stream state (and documents it),
 * mirror-replayer.ts builds and destroys Replayer generations, mirror-parking.ts keeps the pages of
 * tabs left behind, mirror-editor.ts brings an editor that went apart back in step, and
 * mirror-parts.ts and mirror-room.ts show a large change part by part. This file holds the state and
 * carries out the decisions.
 */
import type { Replayer } from "@rrweb/replay";
import { awaitStylesheets } from "./first-look";
import {
  EventType,
  IncrementalSource,
  NATURAL_SIZE,
  type Down,
  type eventWithTime,
  type PictureSizes,
  type ResumeCursor,
  type TabId,
} from "@mirror/protocol";
import type { EventPipeline } from "./pipeline";
import {
  createRebuildRestoreHooks,
  type RebuildRestoreHooks,
  type RebuildRestorePoint,
} from "./rebuild-restore";
import { deepActiveElement } from "./input/keys";
import { createParkedPages } from "./mirror-parking";
import { createEditorCatchUp } from "./mirror-editor";
import { afterFrame, createChangeParts } from "./mirror-parts";
import { createPartRoom } from "./mirror-room";
import {
  buildLive,
  destroyLive as destroyGeneration,
  disposeRtc,
  forgetLarge,
  isCanvasMutation,
  mediaIn,
  restoreContext,
  type BuildLiveOptions,
  type BuildResult,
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
 * How long a page in view waits for what it missed, and a reconnect that did not resume for the
 * snapshot its join payload carries. A hub with none cached asks the page itself, which normally
 * answers well within this.
 */
export const RECONNECT_SNAPSHOT_WAIT_MS = 5_000;
/** A large message is on its way, and may be what is waited for: when to look again. */
const ARRIVING_CHECK_MS = 1_000;
/**
 * How long a snapshot asked for, or announced, may take before it is asked for again: the request
 * can be lost (a socket that was connecting), and so can the gateway's answer.
 */
export const SNAPSHOT_OVERDUE_MS = 10_000;

/** The messages the mirror follows (presentation.ts hands them on). */
export type MirrorMessage = Extract<
  Down,
  {
    t:
      | "hello"
      | "driver"
      | "pong"
      | "snapshot"
      | "delta"
      | "caught-up"
      | "subtree"
      | "resync"
      | "rtc-sig";
  }
>;
type Snapshot = Extract<Down, { t: "snapshot" }>;
type Delta = Extract<Down, { t: "delta" }>;

export interface Mirror {
  handle(msg: MirrorMessage): void;
  /** What waited for the end of the IME's composition (MirrorOpts.composition) goes on. */
  compositionEnded(): void;
  /**
   * The focused editor of the replay went apart from the page's: bring just that editor back in
   * step (editable-patch.ts), keeping focus, caret and keyboard. Without such an editor, or when
   * that cannot be done, a fresh snapshot of the page is asked for, once the person pauses typing.
   * @param nodeId The editing host to catch up, focused here or not (default: the focused one).
   *   One that is gone from the page in view, with no editor focused instead, needs nothing.
   */
  reconcileEditable(reason: string, nodeId?: number): void;
  /**
   * The page was hidden, or is shown again, on the same connection: what it holds stays, and the
   * gateway says what it missed, as of a tab shown again. Videos end, as nobody sees them.
   */
  hidden(hidden: boolean): void;
  connectionLost(): void;
  /** `resumed`: the gateway continued this replay from its cursor, so no snapshot is needed. */
  connectionRestored(resumed?: boolean): void;
  /** Where the live replay stands, for resuming after a reconnect; null when it must rebuild. */
  resumeCursor(): ResumeCursor | null;
  /** Every replay this page still holds, shown or parked (a `held` message lists them). */
  heldCursors(): ResumeCursor[];
  selectTab(tab: TabId): void;
  getActiveTab(): TabId | null;
  /** The epoch of the tab's page, when that is the one in view: its node ids are that document's. */
  getEpoch(tab: TabId): number | undefined;
  getIframe(): HTMLIFrameElement | null;
  getReplayer(): Replayer | null;
  /** Recompute how the remote viewport fits after the viewer changes size. */
  refreshViewportLayout(): void;
  /**
   * Lays the page in view out at this size now. The remote page, which is told of it, follows: until
   * then nobody sees a page of the old size in a box of the new one.
   */
  resizeAhead(width: number, height: number): void;
  /** Lets go of hidden pages of tabs that no longer exist. */
  keepTabs(tabs: readonly TabId[]): void;
  /**
   * The page's picture lies over it, or does no longer: nobody sees it move then, and its videos are
   * neither played nor asked for. One that has some is built anew with them once it is in view.
   */
  pictured(on: boolean): void;
  /** Somebody does something: what waits for a page under its picture (`rests`) is there from now on. */
  wake(): void;
  /** Tear down the Replayer and its iframe. */
  teardown(): void;
}

/** The page keeps what is read in place over `pictures`, and not over `moving pictures`. */
export type Resize = "ahead" | "page" | "pictures" | "moving pictures";

export interface MirrorOpts {
  container: HTMLElement;
  pipeline: EventPipeline;
  requestResync(tab: TabId, reason: string): void;
  /** Some of a large message is here, and the rest on its way (GatewaySocket.receiving). */
  arriving?(): boolean;
  now?: () => number;
  /** Shared with the typing echo (pipeline/echo.ts), so its pending edits survive a rebuild. */
  restoreHooks?: RebuildRestoreHooks;
  /** The input listeners live inside this Replayer's iframe: attached again to each new one. */
  attachInteraction?(tab: TabId, replayer: Replayer): () => void;
  /** Sees each Replayer from before its snapshot is cast until it is destroyed. */
  watchReplayer?(tab: TabId, replayer: Replayer): () => void;
  /**
   * Called before some of the page's changes are applied, and what it returns after them.
   * `resize`: another size of the page is among them, or is all there is of them, ahead of the page;
   * or the size of pictures that have come.
   */
  applying?(tab: TabId, replayer: Replayer, resize?: Resize): () => void;
  /** What a change that comes in parts has to know of the person's scrolls, and tell of its own. */
  scrolls?: {
    gliding(tab: TabId): boolean;
    expected(replayer: Replayer, scroller: Element): void;
    shifted(tab: TabId, replayer: Replayer, scroller: Element): void;
  };
  onSnapshotApplied?(snapshot: Snapshot): void;
  /** The page in view has its stylesheets now, which came after it. */
  onStyled?(): void;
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
  /**
   * The person typed so recently that the editor's text is still on its way to the page: its
   * catch-up, and a rebuild for it, wait, or its field would be taken away from under them.
   */
  editableBusy?(): boolean;
  /**
   * The IME's composition in the page in view, with letters that have not gone out. While `open`, a
   * new snapshot of the page waits, or a change that takes the field away, and so does all that
   * follows it: either would end the composition and lose its text. Then it is `sent` as it stands,
   * for one that was left open.
   */
  composition?: { open(): boolean; send(): void };
  /** An editor was brought back in step in place: what held it apart is settled. */
  onEditablePatched?(): void;
  /** It is about to be: its nodes go, with the caret in them. Whether the page has its focus there. */
  onEditablePatching?(nodeId: number): boolean;
  /**
   * The live replay of `tab` has been given its stream up to `nextSeq - 1` of `epoch` (a delta
   * applied, or a snapshot shown); input acks wait for this (input/input-seq.ts).
   */
  onApplied?(tab: TabId, epoch: number, nextSeq: number): void;
  /** WebRTC is created and destroyed with each Replayer generation. */
  rtc?: MirrorRtcOptions;
  /** How many tabs left behind stay built, hidden, so that returning to them is immediate. */
  parkedTabs?: number;
  /**
   * Calls back once nobody waits for this browser. A page is put together behind its picture then, a
   * step at each call; without this, at once.
   */
  calm?(work: () => void): void;
  /**
   * Whether nobody does anything here, nor waits for an answer, nor sees any of this change to a page that
   * lies under its picture: it waits a moment then.
   */
  rests?(replayer: Replayer, data: readonly eventWithTime[]): boolean;
}

/** A page that is put together, on a stage of its own. */
interface Building {
  message: Snapshot;
  stage: HTMLDivElement;
  steps: ReturnType<typeof buildLive>;
}

export function createMirror(opts: MirrorOpts): Mirror {
  const now = opts.now ?? Date.now;
  const restoreHooks = opts.restoreHooks ?? createRebuildRestoreHooks();
  /** The stream state (see mirror-sync.ts) and the page in view. */
  const sync: SyncState = {
    activeTab: null,
    snapshotPending: false,
    catchUp: null,
    asked: false,
  };
  let state: LiveState | null = null;
  const createWait = () => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const wait = {
      clear() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
      },
      start(ms: number, over: () => void) {
        wait.clear();
        timer = setTimeout(over, ms);
      },
      /** For an answer: what is arriving is not asked for again, however slow the link is. */
      startAnswer(ms: number, late: () => void) {
        wait.start(ms, () =>
          opts.arriving?.() === true ? wait.startAnswer(ARRIVING_CHECK_MS, late) : late(),
        );
      },
    };
    return wait;
  };
  const switchWait = createWait();
  /** Asks for a snapshot if a reconnect's join payload brought none. */
  const reconnectWait = createWait();
  /** Asks again for a snapshot that is pending for too long. */
  const overdueWait = createWait();
  let pendingRestore: RebuildRestorePoint | null = null;
  /** What waits for a composition to end (opts.composition), and all that came after it. */
  let held: MirrorMessage[] | null = null;
  let viewerId: string | null = null;
  let isDriver = true;
  let viewportLimit: Extract<Down, { t: "hello" }>["viewportLimit"];
  let pictured = false;
  /** Behind its picture, step by step; what comes for the page meanwhile is `held`. */
  let building: Building | null = null;

  const destroyLive = (live: LiveState) => destroyGeneration(opts.rtc, live);
  /** Pages that are gone, but for their end, which takes this browser's time as well: by their stages. */
  const ending = new Map<Element, () => void>();
  const endLater = (stage: Element, end: () => void) => {
    if (!pictured || opts.calm === undefined) return end();
    ending.set(stage, end);
    opts.calm(() => ending.delete(stage) && end());
  };
  const heldCursors = (): ResumeCursor[] => {
    const held = parked.cursors();
    if (state !== null && !state.needsSnapshot && !held.some((cursor) => cursor.tab === state!.tab))
      held.push({ tab: state.tab, epoch: state.epoch, nextSeq: state.nextSeq });
    return held;
  };
  const notifyHeld = () => opts.onHeldChange?.(heldCursors());
  const parked = createParkedPages(
    opts.parkedTabs ?? 0,
    (live) => endLater(live.stage, () => destroyLive(live)),
    () => notifyHeld(),
  );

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

  const captureInteraction = () => {
    if (state !== null)
      pendingRestore = restoreHooks.capture(state.replayer.iframe, {
        ...restoreContext(state.replayer),
        partial: state.room.isOpen(),
      });
  };

  /**
   * Clears the page in view, and only that: hidden pages have to stay where they are, and a picture
   * over it is not the mirror's.
   */
  const clearForeground = (keep?: Element) => {
    const hidden = parked.stages();
    for (const stage of ending.keys()) hidden.add(stage);
    if (building !== null) hidden.add(building.stage);
    for (const child of [...opts.container.children])
      if (/^mirror-/.test(child.className) && child !== keep && !hidden.has(child)) child.remove();
  };

  const addStatus = (message: string): HTMLElement => {
    const status = opts.container.ownerDocument.createElement("p");
    status.className = "mirror-status";
    status.setAttribute("role", "status");
    status.textContent = message;
    opts.container.appendChild(status);
    return status;
  };

  const renderStatus = (message: string) => {
    clearForeground();
    opts.container.dataset.mirrorState = "waiting";
    addStatus(message);
  };

  /** What is said of a page in view that has no styles yet. */
  let unstyledStatus: HTMLElement | null = null;
  /** Bare text is not to be seen; under a picture nobody sees it. */
  const coverUnstyled = () => {
    unstyledStatus?.remove();
    unstyledStatus = null;
    if (state === null) return;
    if (state.unstyled && !pictured) {
      state.stage.dataset.unstyled = "";
      unstyledStatus = addStatus("正在显示页面…");
    } else delete state.stage.dataset.unstyled;
  };

  const discard = (message: string, samePage = false) => {
    const oldState = state;
    state = null;
    opts.pipeline.reset(samePage);
    if (oldState !== null) destroyLive(oldState);
    renderStatus(message);
  };

  /**
   * Canvases and video arrive over WebRTC, which ends with the view: a page that asked for some
   * must be rebuilt to show it again. A lane nothing asked anything of stays with its page, for a
   * video the page adds later.
   */
  const endMedia = (live: LiveState) => {
    if (endStreams(live)) live.needsSnapshot = true;
  };
  const endStreams = (live: LiveState): boolean => {
    const rtc = live.rtc;
    if (rtc === null || !rtc.hasMediaRequests()) return false;
    live.rtc = null;
    disposeRtc(opts.rtc, live.tab, rtc);
    return true;
  };

  /** A page that left the view: parked if it can be kept, else gone. */
  const leave = (live: LiveState) => {
    endMedia(live);
    if (!parked.canPark(live)) {
      destroyLive(live);
      return;
    }
    live.detachInteraction();
    live.detachInteraction = () => {};
    live.room.stop();
    parked.park(live);
  };

  /** Takes the page in view off the screen, keeping it if it can be kept. */
  const setAside = (message: string) => {
    const live = state;
    state = null;
    opts.pipeline.reset();
    if (live !== null) leave(live);
    renderStatus(message);
  };

  const endTabSwitch = () => {
    switchWait.clear();
    sync.catchUp = null;
    delete opts.container.dataset.switching;
    // Without a connection the page in view stays, though another tab was chosen meanwhile.
    if (state !== null) state.stage.inert = state.tab !== sync.activeTab;
  };

  /**
   * The page is shown and takes input at once; the gateway says what it has missed, and refuses
   * input made on a document the tab has left meanwhile (its messages name their epoch). Without an
   * answer the whole page is asked for, but one that comes after all is still taken.
   */
  const awaitCatchUp = (tab: TabId) => {
    sync.catchUp = "waiting";
    switchWait.startAnswer(RECONNECT_SNAPSHOT_WAIT_MS, () => {
      if (sync.catchUp !== "waiting") return;
      sync.asked = true;
      opts.requestResync(tab, "tab selected");
      awaitCatchUp(tab);
    });
  };

  const awaitOverdue = () =>
    overdueWait.startAnswer(SNAPSHOT_OVERDUE_MS, () => {
      const tab = sync.activeTab;
      if (!sync.snapshotPending || tab === null) return;
      // Still pending: the request or its answer was lost. Without this the page would wait,
      // ignoring every delta, until the connection itself was lost.
      opts.requestResync(tab, "snapshot overdue");
      awaitOverdue();
    });

  const setSnapshotPending = (pending: boolean) => {
    const was = sync.snapshotPending;
    sync.snapshotPending = pending;
    if (pending) opts.container.dataset.resyncPending = "true";
    else delete opts.container.dataset.resyncPending;
    if (!pending) overdueWait.clear();
    else if (!was) awaitOverdue();
  };

  const awaitSnapshot = (tab: TabId) => {
    if (state?.tab === tab) state.needsSnapshot = true;
    setSnapshotPending(true);
  };

  const requestFreshSnapshot = (tab: TabId, reason: string) => {
    if (sync.snapshotPending) return;
    awaitSnapshot(tab);
    opts.requestResync(tab, reason);
  };

  const commitSnapshot = (live: LiveState, message: Snapshot) => {
    live.viewport = extractSnapshotViewport(message) ?? live.viewport;
    setSnapshotPending(false);
    opts.container.dataset.mirrorState = "live";
    applyViewportLayout();
    opts.onSnapshotApplied?.(message);
    opts.onApplied?.(live.tab, live.epoch, live.nextSeq);
  };

  const addEvent = (live: LiveState, event: eventWithTime): boolean => {
    if (isCanvasMutation(event)) {
      void live.canvas.apply(event);
      return true;
    }
    try {
      const processed = opts.pipeline.run(event, { tab: live.tab, nowMs: now() });
      if (processed !== null) {
        live.replayer.addEvent(processed);
        forgetLarge(live.replayer, processed);
      }
      return true;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      requestFreshSnapshot(live.tab, `replayer.addEvent: ${detail}`);
      return false;
    }
  };

  const parts = createChangeParts({
    apply: (delta) => applyDelta(delta),
    nextFrame: (shown) => afterFrame(opts.container.ownerDocument.defaultView!, shown),
    rests: ({ data }) => pictured && state !== null && opts.rests?.(state.replayer, data) === true,
  });

  const begin = (
    message: Snapshot,
    {
      viewport = null,
      restorePoint = null,
      inSteps = false,
    }: Partial<Pick<BuildLiveOptions, "viewport" | "restorePoint" | "inSteps">> = {},
  ): Building => {
    const stage = opts.container.ownerDocument.createElement("div");
    stage.className = "mirror-stage";
    const mount = opts.container.ownerDocument.createElement("div");
    mount.className = "mirror-replayer";
    stage.appendChild(mount);
    if (inSteps) stage.dataset.parked = "true";
    opts.container.appendChild(stage);
    const steps = buildLive({
      message,
      inSteps,
      stage,
      mount,
      viewport,
      document: opts.container.ownerDocument,
      pipeline: opts.pipeline,
      now,
      rtc: opts.rtc,
      quiet: () => pictured,
      restoreHooks,
      restorePoint,
      onRestoreUnused: (point) => {
        pendingRestore = point;
      },
      createRoom: (replayer) =>
        createPartRoom({
          node: (id) => replayer.getMirror().getNode(id) as Node | null,
          gliding: () => opts.scrolls?.gliding(message.tab) === true,
          expected: (scroller) => opts.scrolls?.expected(replayer, scroller),
          shifted: (scroller) => opts.scrolls?.shifted(message.tab, replayer, scroller),
          place: ({ id, x, y, end }) =>
            void addEvent(state!, {
              type: EventType.IncrementalSnapshot,
              timestamp: now(),
              data: { source: IncrementalSource.Scroll, id, x, y, ...(end && { end }) },
            }),
        }),
      // One in steps is not in view yet, and what it is told of its scrollers would be taken for that one's.
      ...(opts.watchReplayer === undefined || inSteps
        ? {}
        : { watchReplayer: (replayer: Replayer) => opts.watchReplayer!(message.tab, replayer) }),
      copyArrives: (replayer) =>
        state?.replayer === replayer
          ? opts.applying?.(message.tab, replayer, "pictures")
          : undefined,
    });
    return { message, stage, steps };
  };

  /** `ready`: it has been put together already. */
  const rebuild = (message: Snapshot, ready?: { stage: HTMLDivElement; built: BuildResult }) => {
    // scripts/perf-load.mjs reads these from the page's performance timeline.
    const rebuildStart = performance.now();
    if (ready === undefined) stopBuilding();
    held = null;
    editor.reset();
    parts.reset();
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
    if (state !== null && state.tab !== message.tab) setAside("正在显示页面…");
    else discard("正在显示页面…", message.reason !== "nav");
    parked.drop(message.tab);
    sync.activeTab = message.tab;
    building = null;
    clearForeground(ready?.stage);
    let built = ready?.built;
    if (built === undefined) {
      opts.container.dataset.mirrorState = "building";
      built = finish(begin(message, { viewport, restorePoint }));
    }
    if (!built.ok) {
      renderStatus("正在恢复页面…");
      setSnapshotPending(false);
      requestFreshSnapshot(message.tab, `snapshot replay: ${built.detail}`);
      return;
    }
    const { live, rest } = built;
    state = live;
    if (ready !== undefined) {
      delete live.stage.dataset.parked;
      live.detachReplayWatch = opts.watchReplayer?.(live.tab, live.replayer) ?? (() => {});
      for (const event of rest) if (!addEvent(live, event)) break;
      if (restorePoint !== null)
        restoreHooks.restore(live.replayer.iframe, restorePoint, restoreContext(live.replayer));
    }
    live.detachInteraction = opts.attachInteraction?.(message.tab, live.replayer) ?? (() => {});
    commitSnapshot(live, message);
    live.unstyled = awaitStylesheets(live.replayer.iframe.contentDocument!, () => {
      live.unstyled = false;
      if (state !== live) return void delete live.stage.dataset.unstyled;
      coverUnstyled();
      opts.onStyled?.();
    });
    coverUnstyled();
    performance.measure("mirror-rebuild", { start: rebuildStart, detail: message.tab });
  };

  const finish = ({ steps }: Building): BuildResult => {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  };

  const stopBuilding = () => {
    const stopped = building;
    building = null;
    if (stopped === null) return;
    const { stage, steps } = stopped;
    endLater(stage, () => {
      steps.return({ ok: false, detail: "another page is next" });
      stage.remove();
    });
  };

  /** Shows a page that has been put together, and what came for it since. */
  const show = ({ message, stage }: Building, built: BuildResult) => {
    const since = held ?? [];
    if (!built.ok) rebuild(message);
    else if (holds(message)) {
      // Somebody composes in the page that is there still.
      building = null;
      destroyLive(built.live);
      return void held?.push(...since);
    } else rebuild(message, { stage, built });
    for (const next of since) mirror.handle(next);
  };

  /** Puts a page together behind its picture; the one that is there stays until it is ready. */
  const buildInSteps = (message: Snapshot) => {
    stopBuilding();
    // What would be done to another document has no place in this one.
    if (state?.tab === message.tab && state.epoch !== message.epoch) discard("正在显示页面…");
    awaitSnapshot(message.tab);
    // It is here: nothing is overdue.
    for (const wait of [switchWait, reconnectWait, overdueWait]) wait.clear();
    held = parts.drain();
    const current = (building = begin(message, { inSteps: true }));
    const goOn = () =>
      opts.calm!(() => {
        if (building !== current) return;
        const step = current.steps.next();
        if (step.done) show(current, step.value);
        else goOn();
      });
    goOn();
  };
  /** Not while somebody types in it: that goes on in the new one, which is there at once. */
  const mayTakeSteps = (message: Snapshot): boolean => {
    if (!pictured || opts.calm === undefined) return false;
    const { activeElement } = opts.container.ownerDocument;
    return (
      state?.tab !== message.tab ||
      state.epoch !== message.epoch ||
      activeElement !== state.replayer.iframe
    );
  };

  /** Whether the page in view took it. */
  const applyDelta = (message: Delta): boolean => {
    const { plan, catchUp } = planDelta(sync, state, message);
    if (plan.kind === "apply" && removesComposed(state!, plan.data)) {
      hold(state!, message);
      return false;
    }
    sync.catchUp = catchUp;
    switch (plan.kind) {
      case "ignore":
        return false;
      case "resync-unshown":
        if (sync.activeTab === null) sync.activeTab = message.tab;
        requestFreshSnapshot(message.tab, plan.reason);
        return false;
      case "resync":
        requestFreshSnapshot(message.tab, plan.reason);
        return false;
      case "apply": {
        const live = state!;
        const resize = plan.data.some((event) => viewportResize(event))
          ? "page"
          : plan.data.map(resizesPictures).find((pictures) => pictures !== undefined);
        const applied = opts.applying?.(live.tab, live.replayer, resize);
        for (const event of plan.data) {
          const makeRoom = live.room.applying(event);
          if (makeRoom === null) continue;
          if (!addEvent(live, event)) return false;
          makeRoom();
          const size = viewportResize(event);
          if (size !== null && state === live) {
            // The replay resizes its frame; the fit and the size agreement follow it.
            live.viewport = size;
            applyViewportLayout();
            opts.onViewportResized?.(live.tab, size);
          }
        }
        applied?.();
        live.nextSeq = plan.seq + plan.data.length;
        opts.onApplied?.(live.tab, live.epoch, live.nextSeq);
        return true;
      }
    }
  };

  /** An editor's catch-up is told the page in view only while its stream is whole. */
  const editor = createEditorCatchUp({
    container: opts.container,
    page: () =>
      state !== null &&
      state.tab === sync.activeTab &&
      !state.needsSnapshot &&
      !sync.snapshotPending &&
      sync.catchUp === null
        ? state
        : null,
    inView: (live) => state === live && sync.activeTab === live.tab,
    request: (tab, reason, nodeId) => {
      if (opts.requestCatchUp !== undefined) return opts.requestCatchUp(tab, reason, nodeId);
      opts.requestResync(tab, reason);
      return true;
    },
    rebuild: (snapshot) => void (holds(snapshot) || rebuild(snapshot)),
    recover: (reason) => {
      if (sync.activeTab !== null) requestFreshSnapshot(sync.activeTab, reason);
    },
    busy: () => opts.editableBusy?.() === true,
    composing: () => opts.composition?.open() === true,
    patching: (nodeId) => opts.onEditablePatching?.(nodeId) === true,
    patched: () => opts.onEditablePatched?.(),
  });

  /** Keeps a message, and what follows it, until the composition open in the page in view ends. */
  const hold = (live: LiveState, message: MirrorMessage) => {
    held = [message, ...parts.drain()];
    editor.holdRebuild(live, () => {
      if (held === null) return;
      const waiting = held;
      held = null;
      opts.composition?.send();
      for (const next of waiting) mirror.handle(next);
    });
  };

  /**
   * Whether a snapshot of the page in view, in the document it shows, waits for the composition
   * open there. One of another document does not: what is composed has no place in it.
   */
  const holds = (message: Snapshot): boolean => {
    const live = state;
    if (live?.tab !== message.tab || live.epoch !== message.epoch) return false;
    if (opts.composition?.open() !== true) return false;
    awaitSnapshot(message.tab);
    // It is here: nothing is overdue.
    reconnectWait.clear();
    overdueWait.clear();
    hold(live, message);
    return true;
  };

  /** Whether the page's change takes away the field that is composed in. */
  const removesComposed = (live: LiveState, data: readonly eventWithTime[]): boolean => {
    if (opts.composition?.open() !== true) return false;
    const document = live.replayer.iframe.contentDocument;
    const field = document === null ? null : deepActiveElement(document);
    const nodes = live.replayer.getMirror();
    return data.some(
      (event) =>
        event.type === EventType.IncrementalSnapshot &&
        event.data.source === IncrementalSource.Mutation &&
        event.data.removes.some(({ id }) => nodes.getNode(id)?.contains(field) === true),
    );
  };

  const selectTab = (tab: TabId) => {
    if (tab === sync.activeTab) return;
    parts.settle();
    parts.reset();
    stopBuilding();
    held = null;
    editor.cancel();
    sync.activeTab = tab;
    sync.asked = false;
    pendingRestore = null;
    setSnapshotPending(false);
    endTabSwitch();
    const saved = parked.take(tab);
    if (saved !== undefined) {
      const leaving = state;
      state = saved;
      // A picture may have come over it since, or gone.
      saved.animations.quietened();
      opts.pipeline.reset();
      if (leaving !== null) leave(leaving);
      clearForeground(saved.stage);
      delete saved.stage.dataset.parked;
      coverUnstyled();
      saved.stage.inert = false;
      saved.detachInteraction = opts.attachInteraction?.(tab, saved.replayer) ?? (() => {});
      opts.container.dataset.mirrorState = "live";
      applyViewportLayout();
      awaitCatchUp(tab);
      return;
    }
    if (state?.tab === tab) {
      if (state.needsSnapshot) awaitSnapshot(tab);
      else if (parked.canPark(state)) awaitCatchUp(tab);
      return;
    }
    // The gateway answers an activated tab with its snapshot, and the page in view stays until
    // that replaces it. It can no longer be used, as input would reach the tab being left.
    if (state === null) renderStatus("正在切换标签页…");
    else {
      endMedia(state);
      state.stage.inert = true;
      opts.container.dataset.switching = "true";
    }
    switchWait.start(TAB_SWITCH_WAIT_MS, () => {
      delete opts.container.dataset.switching;
      if (sync.activeTab !== tab || state?.tab === tab) return;
      setAside("正在切换标签页…");
      // Already set when the gateway has answered and its snapshot is on the way.
      requestFreshSnapshot(tab, "tab selected");
    });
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
      case "ignore":
        break;
    }
  };

  renderStatus("正在等待页面…");

  const mirror: Mirror = {
    handle(msg) {
      // These say where the page stands, so all that came before them has to be there.
      if (
        msg.t === "snapshot" ||
        msg.t === "resync" ||
        msg.t === "caught-up" ||
        msg.t === "subtree"
      )
        parts.settle();
      if (held !== null && ["delta", "caught-up", "subtree", "resync"].includes(msg.t)) {
        held.push(msg);
        return;
      }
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
          if (editor.awaiting(msg.tab)) {
            if (editor.accept(msg)) break;
            editor.cancel();
          }
          switch (snapshotDecision(sync, state, msg)) {
            case "confirm":
              switchWait.clear();
              sync.catchUp = "snapshot";
              commitSnapshot(state!, msg);
              break;
            case "rebuild":
              if (holds(msg)) break;
              if (mayTakeSteps(msg)) buildInSteps(msg);
              else rebuild(msg);
              break;
            case "ignore":
              break;
          }
          break;
        case "delta":
          parts.take(msg);
          break;
        case "caught-up":
          // An editor's catch-up answered without its subtree: the page has removed that editor
          // (a composer mounted anew on sending), and the deltas just before this remove it here
          // too. Nothing is left to bring back in step.
          if (editor.awaiting(msg.tab)) editor.cancel();
          handleCaughtUp(msg);
          break;
        case "subtree":
          // The editor's catch-up from the gateway's live tree: patched in place, as from a snapshot.
          editor.accept(msg);
          break;
        case "resync":
          // An editor's catch-up opens with this: the page in view stays as it is, usable.
          if (editor.awaiting(msg.tab) && state?.tab === msg.tab) break;
          switch (resyncDecision(sync, state, msg.tab)) {
            case "catch-up-answered": {
              sync.catchUp = catchUpAnswered(sync.catchUp ?? "waiting");
              sync.asked = false;
              // A hub with no snapshot cached answers with the resync alone, and its snapshot
              // follows when the page sends one. The page is not current until a snapshot confirms
              // it: if none comes, ask for one rather than leave it so.
              const { tab } = msg;
              switchWait.startAnswer(RECONNECT_SNAPSHOT_WAIT_MS, () => {
                if (sync.catchUp !== "answered" || sync.activeTab !== tab) return;
                sync.catchUp = null;
                requestFreshSnapshot(tab, "catch-up without snapshot");
              });
              break;
            }
            case "await-snapshot":
              sync.activeTab = msg.tab;
              awaitSnapshot(msg.tab);
              break;
            case "ignore":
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
        case "pong":
          break; // Only its server time, above.
        default:
          msg satisfies never;
      }
    },
    compositionEnded: editor.goOn,
    reconcileEditable: editor.reconcile,
    hidden(hidden) {
      if (hidden) {
        if (state !== null) endMedia(state);
        return;
      }
      // What is here already is not to be sent again.
      parts.settle();
      const tab = sync.activeTab;
      if (tab === null) return;
      if (state?.tab === tab && !state.needsSnapshot && !sync.snapshotPending) awaitCatchUp(tab);
      notifyHeld();
    },
    connectionLost() {
      parts.settle();
      stopBuilding();
      held = null;
      editor.cancel();
      reconnectWait.clear();
      endTabSwitch();
      sync.asked = false;
      if (state === null) renderStatus("连接已断开，正在重连…");
      else {
        endMedia(state);
        opts.container.dataset.connectionStale = "true";
      }
      setSnapshotPending(false);
    },
    connectionRestored(resumed = false) {
      delete opts.container.dataset.connectionStale;
      reconnectWait.clear();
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
      reconnectWait.startAnswer(RECONNECT_SNAPSHOT_WAIT_MS, () => {
        if (sync.snapshotPending && sync.activeTab === tab) opts.requestResync(tab, "ws reconnect");
      });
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
    getEpoch: (tab) => (state?.tab === tab ? state.epoch : undefined),
    getIframe: () => state?.replayer.iframe ?? null,
    getReplayer: () => state?.replayer ?? null,
    refreshViewportLayout: applyViewportLayout,
    resizeAhead(width, height) {
      if (state === null) return;
      const { iframe } = state.replayer;
      const settle = opts.applying?.(state.tab, state.replayer, "ahead");
      iframe.setAttribute("width", String(width));
      iframe.setAttribute("height", String(height));
      settle?.();
    },
    keepTabs: (tabs) => parked.keep(tabs),
    wake: parts.wake,
    pictured(on) {
      if (on === pictured) return;
      parts.wake();
      if (building !== null) show(building, finish(building));
      pictured = on;
      coverUnstyled();
      if (state === null || state.tab !== sync.activeTab) return;
      state.animations.quietened();
      const media = mediaIn(state.replayer.iframe.contentDocument);
      if (on) {
        endStreams(state);
        for (const each of media) each.pause();
      } else if (media.length > 0) requestFreshSnapshot(state.tab, "its media is seen again");
    },
    teardown() {
      stopBuilding();
      held = null;
      editor.reset();
      parts.reset();
      reconnectWait.clear();
      overdueWait.clear();
      endTabSwitch();
      parked.dropAll();
      for (const end of ending.values()) end();
      ending.clear();
      pendingRestore = null;
      discard("页面已停止显示。");
      setSnapshotPending(false);
      delete opts.container.dataset.connectionStale;
      sync.activeTab = null;
      sync.asked = false;
    },
  };
  return mirror;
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

/** Whether pictures of the page have got their size, or lost it. */
function resizesPictures({ type, data }: eventWithTime): Resize | undefined {
  if (type !== EventType.IncrementalSnapshot || data.source !== IncrementalSource.Mutation) return;
  if (!data.attributes.some(({ attributes }) => NATURAL_SIZE in attributes)) return;
  return (data as PictureSizes).moves ? "moving pictures" : "pictures";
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
