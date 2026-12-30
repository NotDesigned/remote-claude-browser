/**
 * One Replayer generation: building it from a snapshot into its own stage, and destroying it with
 * its WebRTC lane, interaction listeners and media repair. mirror.ts decides when; this file only
 * knows how.
 */
import { Replayer } from "@rrweb/replay";
import {
  EventType,
  IncrementalSource,
  type Down,
  type eventWithTime,
  type TabId,
  MIRROR_RECORD_CLASSES,
} from "@mirror/protocol";
import type { EventPipeline } from "./pipeline";
import type { RebuildRestoreHooks, RebuildRestorePoint, RestoreContext } from "./rebuild-restore";
import {
  createCanvasRtc,
  type CanvasRtc,
  type CanvasRtcMessage,
  type CanvasRtcOptions,
} from "./media/canvas-rtc";
import { closeReplayDocument } from "./replay-document";
import { enforceReplayCursorPassthrough, REPLAY_STYLE_RULES } from "./replay-styles";
import { createCanvasCompositor, type CanvasCompositor } from "./media/canvas";
import { naturalSizeReplay } from "./natural-size";
import { popoverReplay } from "./popovers";
import { scriptAnimationReplay } from "./script-animations";
import { latestRemoteFocus, remoteFocusReplay } from "./remote-focus";
import type { PartRoom } from "./mirror-room";
import { inParts, sheetsFirst } from "./mirror-steps";
import { setRules } from "./px-behind";

type Snapshot = Extract<Down, { t: "snapshot" }>;

export interface MirrorRtcOptions {
  send(tab: TabId, lane: string, payload: CanvasRtcMessage | { type: "close" }): void;
  requestCanvases?: boolean;
  create?: (options: CanvasRtcOptions) => CanvasRtc;
  createLane?: () => string;
  onError?: (error: unknown) => void;
}

export interface LiveRtc {
  lane: string;
  controller: CanvasRtc;
  hasMediaRequests(): boolean;
}

export interface LiveState {
  tab: TabId;
  epoch: number;
  nextSeq: number;
  /** Replay validity survives a socket reconnect. */
  needsSnapshot: boolean;
  viewport: { w: number; h: number } | null;
  replayer: Replayer;
  stage: HTMLDivElement;
  mount: HTMLDivElement;
  detachInteraction: () => void;
  detachMediaRestore: () => void;
  /** Ends what watchReplayer started for this generation. */
  detachReplayWatch: () => void;
  rtc: LiveRtc | null;
  /** What is still to come of a large change has its room there. */
  room: PartRoom;
  /** Some of its stylesheets are still to come (first-look.ts). */
  unstyled: boolean;
  /** Paints sampled canvas pictures; the replayer itself is never handed canvas commands. */
  canvas: CanvasCompositor;
  animations: Pick<ReturnType<typeof scriptAnimationReplay>, "quietened">;
}

interface MediaRestoreState {
  target: HTMLMediaElement;
  shouldPlay: boolean;
  currentTime: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  loop: boolean;
}

function captureMediaState(iframe: HTMLIFrameElement): MediaRestoreState[] {
  const document = iframe.contentDocument;
  if (document === null) return [];
  return Array.from(document.querySelectorAll<HTMLMediaElement>("audio, video"), (target) => ({
    target,
    shouldPlay: !target.paused,
    currentTime: target.currentTime,
    playbackRate: target.playbackRate,
    volume: target.volume,
    muted: target.muted,
    loop: target.loop,
  }));
}

function restoreMediaState(states: readonly MediaRestoreState[]): void {
  for (const state of states) {
    const { target } = state;
    // A malformed or not-yet-ready media resource must not turn a best-effort live resume into
    // snapshot recovery. Apply properties independently so muted autoplay still gets its chance.
    try {
      target.muted = state.muted;
    } catch {}
    try {
      target.loop = state.loop;
    } catch {}
    try {
      target.volume = state.volume;
    } catch {}
    try {
      target.playbackRate = state.playbackRate;
    } catch {}
    try {
      target.currentTime = state.currentTime;
    } catch {}
    if (!state.shouldPlay) continue;
    try {
      void target.play().catch(() => {
        // Audible autoplay can be rejected without a user gesture; retain the recorded mute state.
      });
    } catch {
      // Some media implementations can reject play() synchronously.
    }
  }
}

function armLiveMediaRestore(replayer: Replayer): {
  captureAfterSynchronousCast(): void;
  restoreAfterStartLive(): void;
  detach(): void;
} {
  let live = false;
  let fullSnapshotBuilt = false;
  let states: MediaRestoreState[] = [];
  const capture = () => {
    fullSnapshotBuilt = true;
    if (!live) states = captureMediaState(replayer.iframe);
  };
  // Keep this independent of armRestore(): media repair is unconditional, while interaction
  // restore is a conditional one-shot. Full snapshots cast after TO_LIVE need no repair because
  // rrweb's MediaManager already sees a non-paused player and applies their media state directly.
  replayer.on("fullsnapshot-rebuilded", capture);
  return {
    captureAfterSynchronousCast() {
      // A join buffer may contain media-interaction deltas after the FullSnapshot. Capture once
      // more after every synchronous event is cast so a later legitimate pause/play wins.
      if (fullSnapshotBuilt && !live) states = captureMediaState(replayer.iframe);
    },
    restoreAfterStartLive() {
      live = true;
      restoreMediaState(states);
      states = [];
    },
    detach() {
      live = true;
      states = [];
      replayer.off("fullsnapshot-rebuilded", capture);
    },
  };
}

export function isCanvasMutation(event: eventWithTime): boolean {
  return (
    event.type === EventType.IncrementalSnapshot &&
    event.data.source === IncrementalSource.CanvasMutation
  );
}

/** From this many added nodes on, a change is too large to keep. */
const LARGE_ADDS = 500;

/**
 * A live replay never looks back at what it was given. The patched rrweb drops that by number, in
 * thousands, while each conversation opened is some megabytes of it: those go at once, and all but
 * the snapshot (its first two events) with them.
 */
export function forgetLarge(replayer: Replayer, { type, data }: eventWithTime): void {
  if (type !== EventType.IncrementalSnapshot || data.source !== IncrementalSource.Mutation) return;
  if (data.adds.length >= LARGE_ADDS) forgetAll(replayer);
}
const forgetAll = (replayer: Replayer) => void replayer.service.state.context.events.splice(2);

/** Closes a generation's WebRTC lane, telling the gateway first. */
export function disposeRtc(
  options: MirrorRtcOptions | undefined,
  tab: TabId,
  rtc: LiveRtc | null,
): void {
  if (rtc === null) return;
  try {
    options?.send(tab, rtc.lane, { type: "close" });
  } catch (error) {
    options?.onError?.(error);
  }
  rtc.controller.dispose();
}

/** Destroys a generation and removes its stage. */
export function destroyLive(rtcOptions: MirrorRtcOptions | undefined, live: LiveState): void {
  const rtc = live.rtc;
  live.rtc = null;
  disposeRtc(rtcOptions, live.tab, rtc);
  live.detachInteraction();
  live.room.stop();
  live.detachMediaRestore();
  live.detachReplayWatch();
  try {
    live.replayer.destroy();
  } catch {
    // The stage is removed below even if rrweb's irreversible destroy encounters bad state.
  }
  live.stage.remove();
}

/**
 * Replays the interaction restore point once the snapshot and the deltas it carries are cast: the
 * document is then the page as it is now, in which the focused field may have been mounted anew.
 * `cancel` hands back a point that was never applied.
 */
function armRestore(
  restoreHooks: RebuildRestoreHooks,
  replayer: Replayer,
  restorePoint: RebuildRestorePoint | null,
  unused: (restorePoint: RebuildRestorePoint) => void,
): { apply(): void; cancel(): void } {
  if (restorePoint === null) return { apply: () => {}, cancel: () => {} };
  let restored = false;
  return {
    apply() {
      if (restored) return;
      restored = true;
      restoreHooks.restore(replayer.iframe, restorePoint, restoreContext(replayer));
    },
    cancel() {
      if (!restored) unused(restorePoint);
    },
  };
}

/** How the restore hooks find a node of this replay again. */
export function restoreContext(replayer: Replayer): RestoreContext {
  return {
    getId: (node) => replayer.getMirror().getId(node),
    getNode: (id) => replayer.getMirror().getNode(id) as Node | null,
    remoteFocusId: () => {
      const focus = latestRemoteFocus(replayer);
      return focus?.editable ? focus.id : null;
    },
  };
}

export interface BuildLiveOptions {
  message: Snapshot;
  /**
   * A part at a time, behind the page's picture and apart from the page in view: after each it can be
   * left as it is. What follows the page itself in the snapshot is not done to it then, but given back.
   */
  inSteps?: boolean;
  /** The new generation's stage, already in the container, and the Replayer's root inside it. */
  stage: HTMLDivElement;
  mount: HTMLDivElement;
  viewport: LiveState["viewport"];
  document: Document;
  pipeline: EventPipeline;
  now(): number;
  rtc: MirrorRtcOptions | undefined;
  /** Nothing in it is to move or to be heard now, nor are its videos to be asked for. */
  quiet(): boolean;
  restoreHooks: RebuildRestoreHooks;
  restorePoint: RebuildRestorePoint | null;
  /** The restore point was never applied (the build failed first). */
  onRestoreUnused(restorePoint: RebuildRestorePoint): void;
  /**
   * Called with the Replayer before it casts anything, for listeners that must see the snapshot
   * being built; what it returns is called when the generation ends.
   */
  watchReplayer?(replayer: Replayer): () => void;
  /** Called before this browser's own copy of a picture changes the layout; returns as applying. */
  copyArrives?(replayer: Replayer): (() => void) | undefined;
  createRoom(replayer: Replayer): PartRoom;
}

export type BuildResult =
  | { ok: true; live: LiveState; rest: eventWithTime[] }
  /** Everything the attempt created is gone, including `mount`. */
  | { ok: false; detail: string };

/** A step takes no longer than this, but for its last part: a hand that comes back is heard after it. */
const STEP_MS = 10;

/** Builds a live Replayer generation from a snapshot, up to the next step at each call. */
export function* buildLive(options: BuildLiveOptions): Generator<void, BuildResult> {
  const { message, mount, pipeline } = options;
  const [meta, full] = message.data;
  const page =
    options.inSteps && full?.type === EventType.FullSnapshot && meta?.type === EventType.Meta
      ? inParts(full)
      : null;
  let rest = page === null ? [] : message.data.slice(2);
  const initialEvents: eventWithTime[] = page === null ? [] : [meta!, page.empty];
  const initialCanvas: eventWithTime[] = [];
  let replayer: Replayer | null = null;
  let rtc: LiveRtc | null = null;
  let restore: ReturnType<typeof armRestore> = { apply: () => {}, cancel: () => {} };
  let mediaRestore: ReturnType<typeof armLiveMediaRestore> | null = null;
  let unwatch = () => {};
  let settled = false;
  const undo = () => {
    settled = true;
    restore.cancel();
    mediaRestore?.detach();
    unwatch();
    disposeRtc(options.rtc, message.tab, rtc);
    rtc = null;
    try {
      replayer?.destroy();
    } catch {
      // mount.remove() below is the final cleanup path.
    }
    mount.remove();
  };
  const scriptAnimations = scriptAnimationReplay(options.quiet);
  try {
    // Sampled canvases have their own compositor. Never send canvas commands to rrweb.
    for (const event of page === null ? message.data : []) {
      if (isCanvasMutation(event)) initialCanvas.push(event);
      else {
        const processed = pipeline.run(event, { tab: message.tab, nowMs: options.now() });
        if (processed !== null) initialEvents.push(processed);
      }
    }
    if (options.rtc !== undefined) {
      const rtcOptions = options.rtc;
      const lane = rtcOptions.createLane?.() ?? createRtcLane();
      let mediaRequested = false;
      const controller = (rtcOptions.create ?? createCanvasRtc)({
        document: options.document,
        send: (payload) => {
          if (payload.type === "video" || payload.type === "canvas") {
            if (options.quiet()) return;
            mediaRequested = true;
          }
          options.rtc?.send(message.tab, lane, payload);
        },
        ...(rtcOptions.requestCanvases === undefined
          ? {}
          : { requestCanvases: rtcOptions.requestCanvases }),
        onError: rtcOptions.onError,
      });
      rtc = { lane, controller, hasMediaRequests: () => mediaRequested };
    }
    const naturalSizes = naturalSizeReplay((change) => {
      const applied = options.copyArrives?.(replayer!);
      change();
      applied?.();
    });
    const popovers = popoverReplay();
    replayer = new Replayer(initialEvents, {
      root: mount,
      liveMode: true,
      blockClass: MIRROR_RECORD_CLASSES.blockClass,
      // main.tsx forbids all scripts but one of our own before any replay frame is created. This
      // rrweb option enables WebKit input callbacks in that CSP-protected document.
      UNSAFE_replayCanvas: true,
      mouseTail: false,
      // rrweb inserts these rules into the replay document again after every FullSnapshot. Among
      // them, the cursor chrome stays visible but is permanently out of hit testing.
      insertStyleRules: [...REPLAY_STYLE_RULES],
      // Old join-buffer deltas are applied synchronously. rrweb's virtual-DOM optimization
      // otherwise waits for a replay Flush event that live addEvent() does not emit.
      useVirtualDom: false,
      // The play()->pause()->startLive() bridge below is only a synchronous-cast-to-live
      // state hop (pause() is the sole state rrweb accepts TO_LIVE from). rrweb's default
      // pauseAnimation freezes CSS animations via `html.rrweb-paused *{animation-play-state:
      // paused}`, re-injected on every FullSnapshot while not in its internal "playing"
      // state — which includes our permanent live state. That blanks any site whose content
      // is revealed by a CSS entrance animation (opacity 0->1). This mirror never exposes a
      // paused/scrub UI, so keep author animations live.
      pauseAnimation: false,
      plugins: [
        closeNestedReplayDocuments(),
        quietMedia(options.quiet),
        popovers,
        naturalSizes,
        scriptAnimations,
        remoteFocusReplay(),
        ...(rtc === null ? [] : [rtc.controller.replayPlugin]),
      ],
    });

    // rrweb opens the replay document during rebuild. Closing it starts SVG animation timelines;
    // the page's doctype goes to the parser first so it keeps the page's standards mode.
    const iframe = replayer.iframe;
    replayer.on("fullsnapshot-rebuilded", () => closeReplayDocument(iframe.contentDocument));
    replayer.on("scroll-restore", popovers.settle);
    replayer.on("scroll-restore", naturalSizes.settle);
    restore = armRestore(
      options.restoreHooks,
      replayer,
      options.restorePoint,
      options.onRestoreUnused,
    );
    mediaRestore = armLiveMediaRestore(replayer);
    unwatch = options.watchReplayer?.(replayer) ?? (() => {});

    const sandboxTokens = Array.from(replayer.iframe.sandbox);
    if (
      sandboxTokens.length !== 2 ||
      !sandboxTokens.includes("allow-same-origin") ||
      !sandboxTokens.includes("allow-scripts")
    ) {
      throw new Error(`unexpected replay sandbox: ${sandboxTokens.join(" ")}`);
    }
    // rrweb's replay-only default disables iframe scrolling and hit testing. The input listeners
    // live inside that document, so the live mirror must accept native interaction.
    replayer.enableInteract();
    enforceReplayCursorPassthrough(replayer.iframe);

    // Cast the snapshot synchronously before entering live mode, which then plays each event as it
    // is given (patches/@rrweb__replay): older than the snapshot only counts as fast-forward.
    const lastTs = initialEvents.at(-1)?.timestamp;
    if (lastTs !== undefined) {
      replayer.play(Math.max(0, lastTs - initialEvents[0]!.timestamp + 1));
      // rrweb leaves custom events out of a synchronous cast.
      for (const event of initialEvents) scriptAnimations.handler(event, true, { replayer });
      mediaRestore.captureAfterSynchronousCast();
      replayer.pause();
    }
    replayer.startLive(lastTs);
    mediaRestore.restoreAfterStartLive();
    restore.apply();

    if (page !== null) {
      const nodes = replayer.getMirror();
      const view = iframe.contentWindow!;
      const sheets = sheetsFirst(rest, (id) => nodes.getNode(id) !== null);
      rest = sheets.rest;
      for (const event of sheets.sheets) replayer.addEvent(event);
      setRules(view.document, true);
      yield;
      let since = performance.now();
      for (const part of page.parts) {
        replayer.addEvent(part);
        forgetAll(replayer);
        // Laid out now, its time is in this step's.
        void view.document.documentElement.scrollHeight;
        if (performance.now() - since < STEP_MS) continue;
        yield;
        since = performance.now();
      }
      yield;
      popovers.settle();
      naturalSizes.settle();
      for (const { id, left, top } of page.scrolled)
        (nodes.getNode(id) as Element | null)?.scrollTo({ left, top, behavior: "instant" });
      view.scrollTo({ ...page.empty.data.initialOffset, behavior: "instant" });
      // Nobody listens yet, and that these have scrolled is told before the next step.
      yield;
    }
    settled = true;
  } catch (cause) {
    undo();
    return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    // Left as it is.
    if (!settled) undo();
  }

  const built = replayer;
  const builtRtc = rtc;
  const live: LiveState = {
    tab: message.tab,
    epoch: message.epoch,
    nextSeq: message.seq + 1,
    needsSnapshot: false,
    viewport: options.viewport,
    replayer: built,
    stage: options.stage,
    mount,
    detachInteraction: () => {},
    detachMediaRestore: mediaRestore.detach,
    detachReplayWatch: unwatch,
    rtc: builtRtc,
    room: options.createRoom(built),
    animations: scriptAnimations,
    unstyled: false,
    canvas: createCanvasCompositor(
      { getReplayer: () => built },
      {
        isLive: (id) => builtRtc?.controller.isLive(id) === true,
        onError: (error) => console.warn("mirror canvas picture failed", error),
      },
    ),
  };
  for (const event of initialCanvas) void live.canvas.apply(event);
  return { ok: true, live, rest };
}

/** The videos and sounds of a page, and of the pages in it. */
export function mediaIn(document: Document | null | undefined): HTMLMediaElement[] {
  if (!document) return [];
  return [
    ...document.querySelectorAll<HTMLMediaElement>("audio, video"),
    ...[...document.querySelectorAll("iframe")].flatMap((frame) => mediaIn(frame.contentDocument)),
  ];
}

/** Stops what begins to play, by itself or as the page's does, while it is to be `quiet`. */
function quietMedia(quiet: () => boolean) {
  return {
    onBuild(node: { nodeName: string }) {
      if (!/^(audio|video)$/i.test(node.nodeName)) return;
      const media = node as HTMLMediaElement;
      media.addEventListener("play", () => quiet() && media.pause());
    },
  };
}

/**
 * rrweb builds a frame's document with document.open() too (attachDocumentToIframe), and leaves
 * it open: quirks mode whatever the page's doctype, and SVG animations that never start. The
 * document's own onBuild comes once its nodes are all in place; the top document is closed on
 * "fullsnapshot-rebuilded" instead.
 */
export function closeNestedReplayDocuments() {
  return {
    onBuild(node: { nodeType: number }, { replayer }: { replayer: Pick<Replayer, "iframe"> }) {
      if (node.nodeType !== 9 || node === replayer.iframe.contentDocument) return;
      try {
        closeReplayDocument(node as Document);
      } catch {
        // A frame on its way out: its document is of no further use.
      }
    },
  };
}

function createRtcLane(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const random = Math.random().toString(36).slice(2);
  return `${Date.now().toString(36)}-${random}`;
}
