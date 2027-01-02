/**
 * Gateway side of the pixel fallback.
 * (The viewer side is viewer/src/pxview.tsx.)
 *
 * A session has one picture, of whichever tab is in front: the person chooses pictures, not the
 * picture of a tab. H.264 and JPEG viewers both read the X display, including native browser menus.
 * Each active picture has its own window slot. When a window cannot be placed, use
 * Page.startScreencast (JPEG) -> `vid`, or `px` JPEG frames. A still screencast also gets a sharp frame.
 * ALWAYS ack frames (Page.screencastFrameAck) or the screencast stalls. Keep the recorder
 * running in px mode (cheap; makes flip-back instant via fresh snapshot). Backpressure: drop
 * frames for stalled viewers, never queue (D4 rule applies to px too).
 */
import type { Down, PxQuality, Up } from "@mirror/protocol";

import type { BrowserHandle } from "./browser/launch";
import { withDeadline } from "./deadline";
import { pageMetrics, type Screen } from "./browser/screen-metrics";
import type { TabHub } from "./hub/tabhub";
import type { TargetRef } from "./types";
import { zoomLevelFor, type BrowserZoom } from "./browser/browser-zoom";
import { GRAB_MAX_HEIGHT, type PixelWindow } from "./browser/pixel-window";
import type { AreaWatch } from "./px-areas";
import { densityFor, fullColourFor, isBusy } from "./px-density";
import {
  createFfmpegEncoder,
  createGrabEncoder,
  jpegGrabForDisplay,
  type JpegGrabFactory,
  type GrabEncoderFactory,
  type VideoEncoder,
  type VideoEncoderEvents,
  type VideoEncoderFactory,
} from "./px-video";

type ModeMsg = Extract<Up, { t: "mode" }>;
type PixelFrame = Extract<Down, { t: "px" }>;
const DEFAULT_COMMAND_TIMEOUT_MS = 3000;
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 1500;
/** Motion stays JPEG for latency; a still page then gets one `sharp` frame made for text. */
const SHARP_IDLE_MS = 350;
const SHARP_MIN_INTERVAL_MS = 1_500;
const SHARP_MAX_INTERVAL_MS = 30_000;
/** Frames closer than this are real activity, unlike a lone blinking caret. */
const BURST_GAP_MS = 150;
/** How long a page may take to show a zoom: a busy one draws nothing until it is free. */
const ZOOM_SETTLE_MS = 5_000;
/** The reader's place is not worth a longer wait: a busy page answers late. */
const PLACE_MS = 500;
/** A new page that does not show its zoom by then is given it again. */
const ZOOM_AGAIN_MS = 500;
/** A page asked while it goes away has no answer; the next one is asked soon after. */
const ZOOM_RETRY_MS = 20;
/**
 * How many frames a page has drawn at its zoom before the display is read. The display is behind the
 * page, by more the busier the server: with 2, one new page in five was seen at 100% first, with 8
 * none of 80. What only starts to read takes longer to open the display than those take.
 */
const FRAMES_BEFORE_START = 2;
const FRAMES_BEFORE_GOING_ON = 8;
const STATS_INTERVAL_MS = 1_000;
/** Beyond this the held frame is pushed out; at full frame rate the next frame does it for free. */
const VIDEO_FLUSH_MS = 50;
/** How often it is looked whether a viewer that was behind has caught up. */
const CATCH_UP_POLL_MS = 30;
/** 24 fps. Chromium can produce more, which only costs CPU this view has better uses for. */
const VIDEO_MIN_FRAME_GAP_MS = 42;
/** A page that never stops, such as a shimmer on one row, still gets sharp around that row. */
const SHARP_MOTION_INTERVAL_MS = 3_000;
/** But not around a page being scrolled: that one is out of date before it is sent, and holds it up. */
const SHARP_AFTER_INPUT_MS = 500;
/** Square, so a portrait phone keeps its full width. Chromium only ever scales frames down. */
const MAX_FRAME_SIDE = 3840;
const FRAME_JPEG_QUALITY = 80;
const VIDEO_CRF = 16;
/** Without the encoder every frame goes to the viewer, so fewer of them are taken. */
const JPEG_EVERY_NTH_FRAME = 2;
/** A frame that is this share higher or lower than the page is no picture of it. */
const OTHER_SHAPE = 0.02;
const SHARP_FRAME = { format: "png" } as const;
/** How long a new tab's picture waits for the tab to have its size. */
const SIZE_WAIT_MS = 2_000;
/** How often the grab checks its window is still on top and its geometry is still wanted. */
const GRAB_CHECK_MS = 250;
const RESHAPE_WAIT_MS = 1_000;
/** How late a page's recorder may tell of its size: rrweb spaces these 200 ms apart. */
const RECORDER_WAIT_MS = 300;
const RECORDER_POLL_MS = 10;
type ScreencastBrowser = Pick<
  BrowserHandle,
  "send" | "onAttached" | "onDetached" | "onSessionEvent"
>;

/** Reading pictures off the X display, where each client needs a free slot of the screen. */
export interface ScreenGrab {
  window: PixelWindow;
  /** The left edge of this client's slot, or null when the screen is full. */
  acquire(): number | null;
  release(): void;
  available(): boolean;
  createEncoder?: GrabEncoderFactory;
  createJpeg?: JpegGrabFactory;
}

export interface ScreencastOpts {
  browser: ScreencastBrowser;
  hubFor(tabId: string): TabHub | undefined;
  publish(msg: Down): void;
  onError?: (error: unknown) => void;
  commandTimeoutMs?: number;
  firstFrameTimeoutMs?: number;
  /** A viewer cannot keep up, so frames should wait rather than be encoded and queued. */
  backlogged?(): boolean;
  /** Frames sent to a viewer wait on their way: another would only make the picture older. */
  behind?(): boolean;
  /** Someone sees the picture; while nobody does, it stands ready but nothing is encoded. */
  seen?(): boolean;
  /** How much of its processors the server uses, in percent; null when that is not known. */
  busy?(): number | null;
  /** The tab's page waits for the answer to a dialog, and draws nothing until then. */
  standsStill?(tabId: string): boolean;
  createVideoEncoder?: VideoEncoderFactory;
  /** Lets the highest quality reach device resolution; without it frames stop at CSS pixels. */
  browserZoom?: BrowserZoom;
  /**
   * Tabs the zoom extension cannot reach (temporary contexts, where extensions do not run): they
   * stay at 100% rather than have a failed zoom turn it off for every tab.
   */
  unzoomable?(tabId: string): boolean;
  /**
   * Tabs in a window with a side panel, which the display would show with them: their pictures come
   * from the screencast.
   */
  sharesWindow?(tabId: string): boolean;
  /** The page lays out as on a phone, following its viewport meta tag. */
  mobile?: boolean;
  /** The account's screen, for the page's screen metrics. */
  screen?: Screen;
  /** True when the browser engine owns screen metrics natively (AliasMode personas). */
  nativeScreen?: boolean;
  /** Resizes the browser window's content area when leaving pixel grab. */
  resizeWindow?(tabId: string, width: number, height: number): Promise<void>;
  grab?: ScreenGrab;
  /** Told when a tab's picture begins, changes and ends. */
  areas?: AreaWatch;
  /** Supply both hooks to track pixel ownership. Acquisition must be synchronous. */
  acquirePixel?(tabId: string): boolean;
  /** Called after stop completes or its bounded deadline, including reset/dispose paths. */
  releasePixel?(tabId: string): void;
}

export interface ScreencastController {
  /** What the person chose, for the tab in front and each that comes there after it. */
  handle(msg: ModeMsg): Promise<void>;
  /** This tab is in front from now on: the picture leaves the one before and, if chosen, comes here. */
  front(tabId: string): void;
  /** Synchronously invalidate this tab's pixel work, including a hung mode queue. */
  reset(tabId: string): void;
  /** The page has been given the size its hub now has. */
  resized(tabId: string): void;
  /** The viewer's decoder needs a new stream beginning with a keyframe. */
  requestKeyframe(tabId: string): void;
  /** What `seen` says is no longer what it was: the encoder stops, or a new stream begins. */
  seenChanged(): void;
  modeFor(tabId: string): "dom" | "px" | undefined;
  /**
   * Resolves once the tab's page is at the zoom of its picture, which a new page and a new size leave for
   * a moment: until then a point of the picture is another place in the page.
   */
  zoomed(tabId: string): Promise<void>;
  dispose(): void;
}

interface VideoStream {
  w: number;
  h: number;
  encoder: VideoEncoder;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** The newest frame has gone in a second time. */
  flushed?: boolean;
  /** The newest frame has not gone in at all: a viewer could not keep up. */
  missed?: boolean;
  /** Set while the encoder is paused for a viewer that is behind. */
  pausedTimer?: ReturnType<typeof setInterval>;
  lastFedAt?: number;
  /** A grab encoder cannot skip input, so a viewer that fell behind needs a new stream. */
  lost?: boolean;
}

/** The tab's window in the picture's shape, from when it has a slot of the screen until it is back. */
interface Grab {
  /** The slot's left edge; null while another tab is in front, and has it. */
  left: number | null;
  /** What the running capture shows; absent until it runs. */
  shown?: { left: number; w: number; h: number; zoom: number; fullColour: boolean };
}

interface TabState {
  target: TargetRef;
  hub: TabHub;
  screencasting: boolean;
  /** The server had little time as this picture began, and it stays as it began. */
  beganBusy: boolean;
  lastFrame?: PixelFrame;
  generation: number;
  queueGeneration: number;
  firstFrameTimer?: ReturnType<typeof setTimeout>;
  sharpTimer?: ReturnType<typeof setTimeout>;
  sharpBackoffMs: number;
  sharpNotBefore: number;
  lastSharpInputAt: number;
  lastFrameAt: number;
  lastSharpAt: number;
  /** The sharp picture being taken. */
  sharpShot?: Promise<void>;
  video?: VideoStream;
  jpeg?: Pick<VideoEncoder, "close" | "pause" | "resume">;
  /** Absent when pictures come from the screencast. */
  grab?: Grab;
  grabChecking?: boolean;
  zoomChanging?: boolean;
  /** From when the page is given another zoom until it has it. */
  isZooming?: boolean;
  /** The navigation whose page is not back at its zoom yet: pictures wait for it. */
  heldFor?: object;
  stats: { captured: number; encoded: number; dropped: number };
  videoSeq: number;
  lastJpeg?: Buffer;
  frameCount: number;
  lastCastData?: string;
  /** The last frame that was of another shape than the page. */
  lastOddData?: string;
  fallback?: { generation: number; promise: Promise<void> };
  queue: Promise<void>;
  /** Told once the page has been given a size. */
  onSized?: () => void;
  pixelLease?: { releasing: boolean };
  pixelStop?: Promise<void>;
}

/**
 * Owns only CDP's screencast lane. It deliberately never pauses or replaces AgentLink/TabHub:
 * rrweb keeps recording into the same hub while JPEG frames are shown.
 */
export function createScreencast(opts: ScreencastOpts): ScreencastController {
  if ((opts.acquirePixel === undefined) !== (opts.releasePixel === undefined))
    throw new TypeError("Pixel capacity requires both acquirePixel and releasePixel hooks");
  const tabs = new Map<string, TabState>();
  const sessions = new Map<string, TabState>();
  let chosen: ModeMsg["mode"] = "dom";
  let front: string | undefined;
  /** While the picture is on its way from one tab to another. */
  let moving: Promise<void> | undefined;
  // Chosen by the viewer; applies to every tab of this client session.
  let quality: PxQuality = "balanced";
  let videoWanted = false;
  /** The viewer decodes a colour for each pixel. */
  let fullColourWanted = false;
  // ffmpeg is missing or keeps failing: this session stays on JPEG frames.
  let videoBroken = false;
  let zoomBroken = false;
  // The display or its window cannot be used: this session stays on the screencast.
  let grabBroken = false;
  const screencastParams = () => ({
    format: "jpeg",
    quality: FRAME_JPEG_QUALITY,
    everyNthFrame: videoWanted && !videoBroken ? 1 : JPEG_EVERY_NTH_FRAME,
    maxWidth: MAX_FRAME_SIDE,
    maxHeight: MAX_FRAME_SIDE,
  });
  const zoomWanted = (state: TabState): number => {
    const viewport = state.hub.viewport;
    if (!viewport || !opts.browserZoom || zoomBroken || videoBroken) return 1;
    if (opts.unzoomable?.(state.target.targetId)) return 1;
    if (!videoWanted) return 1;
    const density = quality === "sharp" ? viewport.dpr : densityFor(viewport, state.beganBusy);
    return zoomLevelFor(density, viewport.w, viewport.h);
  };
  const fullColour = ({ hub: { viewport } }: TabState): boolean =>
    fullColourWanted && viewport !== null && fullColourFor(viewport);
  const applyMetrics = async (state: TabState, zoom: number): Promise<void> => {
    if (state.hub.pixelShot) await state.hub.pixelShot;
    const viewport = state.hub.viewport;
    if (!viewport) return;
    const { width, height, fitsWindow, override } = pageMetrics(
      { ...viewport, zoom, grabbing: state.hub.pixelGrabbing },
      opts,
    );
    if (fitsWindow && opts.resizeWindow !== undefined) {
      // Clear any active Emulation override BEFORE resizing the native window so Blink updates its
      // layout viewport to the new window contents size rather than snapping back to stale metrics.
      await sendBounded(state, "Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      await opts.resizeWindow(state.target.targetId, width, height).catch(() => undefined);
      return;
    }
    await sendBounded(state, "Emulation.setDeviceMetricsOverride", override);
  };
  /** Whether the page comes to show a zoom that was set; one that goes leaves it to the next. */
  const zoomShown = async (
    state: TabState,
    zoom: number,
    frames: number,
    waitMs: number,
  ): Promise<boolean> => {
    for (const until = Date.now() + waitMs; current(state) && Date.now() < until;)
      try {
        const drawn = opts.browserZoom!.drawn(state.target, frames, zoom);
        await withDeadline(drawn, until - Date.now(), "The page does not show its zoom");
        return true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, ZOOM_RETRY_MS));
      }
    return false;
  };
  /** Moves the page to a browser zoom. Its layout and reported density stay the same throughout. */
  const syncZoom = async (state: TabState, zoom: number): Promise<void> => {
    const before = state.hub.pixelZoom;
    if (!opts.browserZoom || zoom === before) return;
    state.hub.pixelZoom = zoom;
    state.isZooming = true;
    const place = (act: "notePlace" | "takePlace") =>
      withDeadline(opts.browserZoom![act](state.target), PLACE_MS, `${act}: no answer`).catch(
        report,
      );
    await place("notePlace");
    try {
      // The window is the larger of the two sizes in between, so the page never sees a narrow one.
      // It gets its size back even if the extension is gone: with the next page the zoom is, too.
      if (zoom < before) await opts.browserZoom.set(state.target, zoom).catch(report);
      await Promise.all([
        applyMetrics(state, zoom),
        zoom > before && opts.browserZoom.set(state.target, zoom),
      ]);
      if (zoom > 1) {
        const shown = await zoomShown(state, zoom, FRAMES_BEFORE_START, ZOOM_SETTLE_MS);
        if (!shown && current(state)) throw new Error(`Browser zoom ${zoom} did not take effect`);
      }
      await place("takePlace");
    } catch (error) {
      report(error);
      if (zoom > 1) {
        // Without the zoom the larger window would show a tiny page, so undo all of it.
        // A tab that closed meanwhile says nothing about the zoom of the others.
        if (current(state)) zoomBroken = true;
        state.hub.pixelZoom = 1;
        await applyMetrics(state, 1).catch(report);
        await opts.browserZoom.set(state.target, 1).catch(() => {});
      }
    }
    state.isZooming = false;
    // A new page that was waited for has this zoom now, and never comes to the one before.
    delete state.heldFor;
  };
  /**
   * A per-tab zoom ends with its document, so every new page starts over at 100%: it would show at
   * the wrong scale until its zoom is back, and the picture waits for that.
   */
  const zoomNewPage = async (state: TabState, navigation: object): Promise<void> => {
    const zoom = state.hub.pixelZoom;
    try {
      // A page tells of itself before the browser has it, and that ends a zoom set in between.
      const until = Date.now() + ZOOM_SETTLE_MS;
      do {
        if (state.heldFor !== navigation) return;
        if (Date.now() >= until) throw new Error(`Browser zoom ${zoom} did not take effect`);
        await opts.browserZoom!.set(state.target, zoom);
      } while (!(await zoomShown(state, zoom, FRAMES_BEFORE_GOING_ON, ZOOM_AGAIN_MS)));
    } catch (error) {
      if (state.heldFor !== navigation) return;
      report(error);
      // The picture starts over without a zoom, and with that ends the wait.
      zoomBroken = true;
      reapply(state);
      return;
    }
    if (state.heldFor === navigation) letPictureGo(state);
  };
  const screenshot = (state: TabState, params: Record<string, unknown>): Promise<unknown> => {
    const { hub } = state;
    const shot = sendBounded(state, "Page.captureScreenshot", params);
    const over = Promise.allSettled([hub.pixelShot, shot]).then(() => {
      if (hub.pixelShot === over) delete hub.pixelShot;
    });
    hub.pixelShot = over;
    return shot;
  };
  /** What a screenshot shows: the whole view. */
  const screenshotArea = (state: TabState, w: number, h: number, dpr: number) =>
    // A clip is measured in the window's pixels, of which a zoomed page has more.
    state.hub.pixelZoom > 1
      ? {}
      : {
          clip: {
            x: 0,
            y: 0,
            width: w,
            height: h,
            scale: Math.min(1, MAX_FRAME_SIDE / (w * dpr), MAX_FRAME_SIDE / (h * dpr)),
          },
        };
  const commandTimeoutMs = checkedTimeout(opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
  const firstFrameTimeoutMs = checkedTimeout(
    opts.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS,
  );
  let disposed = false;

  const report = (error: unknown): void => opts.onError?.(error);
  /** The page is asked about each picture that has gone out: what stays over it is not known before. */
  const show = (picture: Extract<Down, { t: "px" | "vid" }>): void => {
    opts.publish(picture);
    opts.areas?.changed(picture.tab);
  };
  /** What reads the display for this tab. It can stop and go on in the same stream. */
  const reader = (state: TabState) =>
    state.grab?.shown === undefined ? undefined : (state.video?.encoder ?? state.jpeg);
  const holdPicture = (state: TabState, navigation: object): void => {
    state.heldFor = navigation;
    reader(state)?.pause?.();
  };
  const letPictureGo = (state: TabState): void => {
    delete state.heldFor;
    if (state.video?.pausedTimer === undefined) reader(state)?.resume?.();
    // A page that has stopped changing is not cast again.
    void ensureFirstFrame(state, state.generation);
  };
  const inFront = (state: TabState): boolean =>
    front === undefined || front === state.target.targetId;
  const current = (state: TabState, generation = state.generation): boolean =>
    !disposed && sessions.get(state.target.sessionId) === state && state.generation === generation;
  /** Not what fails because the tab has closed: a window, for one, often goes with it. */
  const reportFor = (state: TabState) => (error: unknown) => {
    if (current(state)) report(error);
  };
  const sendBounded = async (
    state: TabState,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> =>
    withDeadline(
      opts.browser.send(state.target.sessionId, method, params),
      commandTimeoutMs,
      `${method} timed out after ${commandTimeoutMs}ms`,
    );
  const clearFirstFrameTimer = (state: TabState): void => {
    if (state.firstFrameTimer !== undefined) clearTimeout(state.firstFrameTimer);
    state.firstFrameTimer = undefined;
    clearTimeout(state.sharpTimer);
    state.sharpTimer = undefined;
  };
  /** Replaces the last JPEG with a frame fit for reading once the page has stopped changing. */
  const captureSharp = async (
    state: TabState,
    generation: number,
    duringMotion: boolean,
  ): Promise<void> => {
    const viewport = state.hub.viewport;
    const seen = state.frameCount;
    if (!viewport || !state.screencasting || state.hub.mode !== "px") return;
    if (!current(state, generation)) return;
    state.lastSharpAt = Date.now();
    try {
      const shot = (await screenshot(state, {
        ...SHARP_FRAME,
        optimizeForSpeed: true,
        fromSurface: true,
        captureBeyondViewport: false,
        ...screenshotArea(state, viewport.w, viewport.h, viewport.dpr),
      })) as { data?: unknown };
      // On a still page a newer frame means this picture is out of date and schedules its own.
      // On a moving page the viewer patches whatever keeps changing back over it.
      if (!current(state, generation) || state.hub.mode !== "px" || state.heldFor) return;
      if (state.hub.viewport !== viewport) return;
      if (!duringMotion && state.frameCount !== seen) return;
      if (typeof shot.data !== "string" || shot.data.length === 0) return;
      state.lastFrame = {
        t: "px",
        tab: state.target.targetId,
        data: shot.data,
        w: viewport.w,
        h: viewport.h,
      };
      state.sharpBackoffMs = Math.min(SHARP_MAX_INTERVAL_MS, state.sharpBackoffMs * 2);
      state.sharpNotBefore = Date.now() + state.sharpBackoffMs;
      show(state.lastFrame);
    } catch (error) {
      if (current(state, generation)) report(error);
    }
  };
  const takeSharp = (state: TabState, duringMotion = false): void => {
    state.sharpShot ??= captureSharp(state, state.generation, duringMotion).finally(() => {
      delete state.sharpShot;
    });
  };
  /** Once the one being taken is done. */
  const takeNext = (state: TabState): void =>
    void state.queue.then(() => state.sharpShot).then(() => takeSharp(state));
  const stopVideo = (state: TabState): void => {
    state.jpeg?.close();
    delete state.jpeg;
    const video = state.video;
    if (!video) return;
    state.video = undefined;
    clearTimeout(video.flushTimer);
    clearInterval(video.pausedTimer);
    video.encoder.close();
  };
  /**
   * What the display shows meanwhile is not read, so it need not be skipped, which an encoded stream
   * does not allow: the next frame is of the page as it is then.
   */
  const pauseWhileBehind = (state: TabState, video: VideoStream): void => {
    if (video.pausedTimer !== undefined || !video.encoder.pause || !opts.behind?.()) return;
    video.encoder.pause();
    video.pausedTimer = setInterval(() => {
      if (state.video === video && (state.heldFor || opts.behind?.())) return;
      clearInterval(video.pausedTimer);
      delete video.pausedTimer;
      video.encoder.resume?.();
    }, CATCH_UP_POLL_MS);
    video.pausedTimer.unref?.();
  };
  const startVideo = (state: TabState, w: number, h: number): void => {
    stopVideo(state);
    if (opts.seen?.() === false) return;
    const tab = state.target.targetId;
    const grab = state.grab?.shown && state.grab;
    const events: VideoEncoderEvents = {
      onConfig({ codec, description }) {
        if (state.video === video)
          opts.publish({
            t: "vid-cfg",
            tab,
            codec,
            description: description.toString("base64"),
          });
      },
      onChunk(data, key) {
        if (state.video !== video) return;
        if (grab) {
          state.stats.captured++;
          // A viewer cannot skip a frame, so it starts again with a new stream.
          if (video.lost || opts.backlogged?.()) {
            video.lost = true;
            state.stats.dropped++;
            return;
          }
          state.stats.encoded++;
        }
        show({ t: "vid", tab, seq: state.videoSeq++, key, w, h, data });
        if (grab) pauseWhileBehind(state, video);
      },
      onFailure(error) {
        if (state.video !== video) return;
        state.video = undefined;
        clearTimeout(video.flushTimer);
        report(error);
        if (!grab) {
          videoBroken = true;
          return;
        }
        grabBroken = true;
        reapply(state);
      },
    };
    const video: VideoStream = {
      w,
      h,
      encoder: grab?.shown
        ? (opts.grab?.createEncoder ?? createGrabEncoder)(
            VIDEO_CRF,
            {
              left: grab.shown.left,
              ...grabSize(w, h, grab.shown.zoom),
              ...(grab.shown.fullColour ? { fullColour: true } : {}),
            },
            events,
          )
        : (opts.createVideoEncoder ?? createFfmpegEncoder)(VIDEO_CRF, events),
    };
    state.video = video;
    if (grab && state.heldFor) video.encoder.pause?.();
  };
  /**
   * ffmpeg gives one frame less than went in. When the next is not right behind it, the same frame
   * goes in again, so that a keystroke is not left waiting. Which frame it is that comes out then is
   * the version's own: 6.1 loses the very first one and gives each of the others at once. Every one is
   * shown, therefore, and one that says nothing new changes nothing.
   */
  const flushVideo = (state: TabState, video: VideoStream): void => {
    clearTimeout(video.flushTimer);
    video.flushTimer = setTimeout(() => {
      if (video.missed) return writeVideoFrame(state, video);
      if (state.video !== video || !state.lastJpeg || video.flushed) return;
      video.flushed = true;
      video.encoder.write(state.lastJpeg);
    }, VIDEO_FLUSH_MS);
    video.flushTimer.unref?.();
  };
  const writeVideoFrame = (state: TabState, video: VideoStream): void => {
    if (state.video !== video || !state.lastJpeg) return;
    // A frame dropped here costs nothing; one dropped after encoding would break the decoder.
    if (opts.backlogged?.() || opts.behind?.() || video.encoder.busy?.()) {
      video.missed = true;
    } else {
      video.missed = false;
      video.lastFedAt = Date.now();
      video.flushed = false;
      state.stats.encoded++;
      video.encoder.write(state.lastJpeg);
    }
    flushVideo(state, video);
  };
  const feedVideo = (state: TabState, w: number, h: number): void => {
    if (state.video?.w !== w || state.video.h !== h) startVideo(state, w, h);
    const video = state.video;
    if (!video || !state.lastJpeg) return;
    if (video.missed) state.stats.dropped++;
    // Over the frame rate limit only the newest picture waits, and it still goes out on time.
    const wait = (video.lastFedAt ?? 0) + VIDEO_MIN_FRAME_GAP_MS - Date.now();
    clearTimeout(video.flushTimer);
    if (wait > 0) {
      video.flushTimer = setTimeout(() => writeVideoFrame(state, video), wait);
      video.flushTimer.unref?.();
      return;
    }
    writeVideoFrame(state, video);
  };
  /** A viewer that joined or lost its place needs a new stream beginning with a keyframe. */
  const restartVideo = (state: TabState): void => {
    if (!state.screencasting) return;
    opts.areas?.begin(state.target.targetId);
    const shown = state.grab?.shown;
    if (shown) {
      if (videoWanted && !videoBroken) startVideo(state, shown.w, shown.h);
      return;
    }
    if (!videoWanted || videoBroken || !state.lastJpeg || !state.lastFrame) return;
    startVideo(state, state.lastFrame.w, state.lastFrame.h);
    feedVideo(state, state.lastFrame.w, state.lastFrame.h);
  };
  const noteMotionFrame = (state: TabState): void => {
    const now = Date.now();
    const bursting = now - state.lastFrameAt < BURST_GAP_MS;
    // A blinking caret must not cost a full lossless picture every half second, while typing or
    // scrolling should turn sharp again straight away.
    if (bursting || state.hub.lastInputAt > state.lastSharpInputAt) {
      state.sharpBackoffMs = SHARP_MIN_INTERVAL_MS / 2;
      state.sharpNotBefore = 0;
      state.lastSharpInputAt = state.hub.lastInputAt;
    }
    state.lastFrameAt = now;
    state.frameCount++;
    const generation = state.generation;
    const whenStill = Math.max(now + SHARP_IDLE_MS, state.sharpNotBefore);
    const motionDue = state.lastSharpAt + SHARP_MOTION_INTERVAL_MS;
    // At device resolution moving frames already look like still ones.
    const duringMotion =
      bursting &&
      motionDue < whenStill &&
      state.hub.pixelZoom <= 1 &&
      now - state.hub.lastInputAt > SHARP_AFTER_INPUT_MS;
    state.sharpTimer = setTimeout(
      () => {
        state.sharpTimer = undefined;
        if (current(state, generation)) takeSharp(state, duringMotion);
      },
      Math.max(0, (duringMotion ? motionDue : whenStill) - now),
    );
    state.sharpTimer.unref?.();
  };
  const invalidate = (state: TabState): boolean => {
    const wasScreencasting = state.screencasting;
    opts.areas?.stop(state.target.targetId);
    stopVideo(state);
    delete state.lastJpeg;
    state.generation++;
    clearFirstFrameTimer(state);
    state.fallback = undefined;
    state.screencasting = false;
    delete state.lastFrame;
    delete state.heldFor;
    return wasScreencasting;
  };
  const acquirePixel = (state: TabState): boolean => {
    if (!opts.acquirePixel) return true;
    if (state.pixelLease) return !state.pixelLease.releasing;
    if (!opts.acquirePixel(state.target.targetId)) return false;
    state.pixelLease = { releasing: false };
    return true;
  };
  const stopAndRelease = (state: TabState, stop: boolean): Promise<void> => {
    if (state.pixelStop) return state.pixelStop;
    const lease = state.pixelLease;
    const release = () => {
      if (!lease || state.pixelLease !== lease) return;
      delete state.pixelLease;
      opts.releasePixel?.(state.target.targetId);
    };
    if (!stop) {
      release();
      return Promise.resolve();
    }
    if (lease) lease.releasing = true;
    const stopped = sendBounded(state, "Page.stopScreencast")
      .then(() => undefined)
      .finally(() => {
        release();
        if (state.pixelStop === stopped) delete state.pixelStop;
      });
    state.pixelStop = stopped;
    return stopped;
  };
  const stopQuietly = (state: TabState, stop = true): void => {
    void stopAndRelease(state, stop).catch(() => undefined);
  };
  /**
   * Another tab is in front from now on. This one keeps its picture's zoom and size, and draws
   * nothing: its page sees nothing of that, and is at once as it was when it comes back.
   */
  const stepAside = async (state: TabState): Promise<void> => {
    const { heldFor, grab } = state;
    const stop = invalidate(state);
    // A page that came just before gets its zoom when the tab is back.
    if (heldFor) state.heldFor = {};
    if (grab && grab.left !== null) {
      state.grab = { left: null };
      const { targetId } = state.target;
      // The side panel in front needs the window drawn.
      const drawn = opts.sharesWindow?.(targetId) === true;
      await opts.grab!.window.stepAside(targetId, drawn).catch(reportFor(state));
      opts.grab!.release();
    }
    await stopAndRelease(state, stop).catch(reportFor(state));
  };
  /**
   * Gives the display back, with the window as it was. A tab that was opened from a picture and had
   * none itself has only its window to bring back.
   */
  const endGrab = async (state: TabState): Promise<void> => {
    const { grab } = state;
    delete state.grab;
    state.hub.pixelGrabbing = false;
    try {
      await opts.grab?.window.restore(state.target.targetId);
    } catch (error) {
      reportFor(state)(error);
    } finally {
      if (grab && grab.left !== null) opts.grab?.release();
    }
  };
  const canGrab = (state: TabState): boolean => {
    const viewport = state.hub.viewport;
    return !!(
      opts.grab &&
      viewport &&
      !grabBroken &&
      !opts.sharesWindow?.(state.target.targetId) &&
      viewport.w * zoomWanted(state) <= MAX_FRAME_SIDE &&
      viewport.h * zoomWanted(state) <= GRAB_MAX_HEIGHT
    );
  };
  /**
   * Puts the window on the display and starts reading it. Throws if any of that fails. The tab can
   * leave the pixel view, or close, during any wait: `grab` is no longer its slot then, and the
   * window is on its way back.
   */
  const beginGrab = async (state: TabState, grab: Grab, left: number): Promise<void> => {
    state.hub.pixelGrabbing = true;
    const viewport = state.hub.viewport!;
    const target = state.target.targetId;
    const wanted = zoomWanted(state);
    const place = (zoom: number) => {
      const { width, height } = grabSize(viewport.w, viewport.h, zoom);
      return opts.grab!.window.place(target, left, width, height, zoom > 1);
    };
    // A page that fills its window would lay out at every size this takes on its way, and once more
    // on its way back: Chromium gives it the size the window had when its override began.
    const { fitsWindow } = pageMetrics({ ...viewport, zoom: 1, grabbing: false }, opts);
    const kept = fitsWindow ? applyMetrics(state, state.hub.pixelZoom) : undefined;
    kept?.catch(() => undefined);
    // Before that is waited for, as a covered window would not answer the page's commands.
    await place(wanted);
    await kept;
    if (state.grab !== grab) return;
    if (wanted === state.hub.pixelZoom) await applyMetrics(state, wanted);
    else await syncZoom(state, wanted);
    // A crash reset has put the window back already.
    if (state.grab !== grab) return;
    const zoom = state.hub.pixelZoom;
    if (zoom !== wanted) await place(zoom);
    if (state.grab !== grab) return;
    delete state.lastFrame;
    delete state.lastJpeg;
    grab.shown = { left, w: viewport.w, h: viewport.h, zoom, fullColour: fullColour(state) };
    if (videoWanted && !videoBroken) {
      startVideo(state, viewport.w, viewport.h);
    } else {
      const jpeg = (opts.grab!.createJpeg ?? jpegGrabForDisplay(process.env))(
        { left, ...grabSize(viewport.w, viewport.h, zoom) },
        {
          onFrame(data) {
            if (!current(state) || state.jpeg !== jpeg) return;
            state.lastFrame = {
              t: "px",
              tab: target,
              data: data.toString("base64"),
              w: viewport.w,
              h: viewport.h,
            };
            state.stats.captured++;
            if (opts.backlogged?.()) state.stats.dropped++;
            else {
              state.stats.encoded++;
              show(state.lastFrame);
            }
          },
          onFailure(error) {
            if (state.jpeg !== jpeg) return;
            delete state.jpeg;
            report(error);
            grabBroken = true;
            reapply(state);
          },
        },
      );
      state.jpeg = jpeg;
      if (state.heldFor) jpeg.pause?.();
    }
  };
  /** A page still being given its first size would take it over that of its picture. */
  const sized = async (state: TabState): Promise<void> => {
    if (state.hub.viewport) return;
    const told = new Promise<void>((resolve) => (state.onSized = resolve));
    await withDeadline(told, SIZE_WAIT_MS, "The tab has no size").catch(() => undefined);
  };
  const beginCapture = async (state: TabState): Promise<void> => {
    if (canGrab(state) && (state.grab?.left ?? null) === null) {
      const left = opts.grab!.acquire();
      if (left !== null) state.grab = { left };
    }
    const { grab } = state;
    if (canGrab(state) && grab && grab.left !== null) {
      try {
        await beginGrab(state, grab, grab.left);
        return;
      } catch (error) {
        // A tab that closed or left meanwhile says nothing about the display for the others.
        if (state.grab !== grab) return;
        grabBroken = true;
        report(error);
      }
    }
    if (state.grab !== undefined) {
      await endGrab(state);
      if (state.hub.viewport) await applyMetrics(state, state.hub.pixelZoom);
    }
    await syncZoom(state, zoomWanted(state));
    await sendBounded(state, "Page.startScreencast", screencastParams());
  };
  /** Starts this tab's capture over with whatever it should be using now. */
  const reapply = (state: TabState): void => {
    if (state.zoomChanging) return;
    state.zoomChanging = true;
    state.queue = state.queue
      .then(() => applyMode(state, "px", true))
      .catch(report)
      .finally(() => {
        state.zoomChanging = false;
      });
  };
  /** Takes the window and page out of the picture's zoom, slot and density. */
  const undoPicture = async (state: TabState): Promise<void> => {
    const grabbed = state.grab !== undefined;
    const zoomed = state.hub.pixelZoom > 1;
    if (grabbed) await opts.grab!.window.wake(state.target.targetId).catch(reportFor(state));
    await syncZoom(state, 1);
    await endGrab(state);
    // Zoom stayed at 1 during the grab, so nothing above has returned the page its real density.
    if (grabbed && state.hub.mode === "dom") await applyMetrics(state, 1);
    if (zoomed) await recorded(state);
  };
  /**
   * The page was wide for a moment on its way back, and its recorder may have told of that first: who
   * looks sees the page itself once the picture goes, and is not to see it like that.
   */
  const recorded = async (state: TabState): Promise<void> => {
    const { hub } = state;
    const until = Date.now() + RECORDER_WAIT_MS;
    const drawn = opts.browserZoom!.drawn(state.target, 1);
    await withDeadline(drawn, RECORDER_WAIT_MS, "The page draws nothing").catch(() => undefined);
    const told = () => !hub.viewport || hub.hasGeometry(hub.viewport.w, hub.viewport.h);
    while (current(state) && hub.followsGeometry() && !told() && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, RECORDER_POLL_MS));
  };
  const returnToDom = async (
    state: TabState,
    generation: number,
    error?: unknown,
    urgent = false,
  ): Promise<void> => {
    if (!current(state, generation)) return;
    const reshaped = state.hub.pixelZoom > 1 || state.grab !== undefined;
    const stop = invalidate(state);
    const restoredGeneration = state.generation;
    state.hub.mode = "dom";
    if (error !== undefined) report(error);
    const undone = undoPicture(state).catch(report);
    // The picture stays up while the page changes shape, unless the page has stopped responding.
    if (reshaped && error === undefined && !urgent)
      await Promise.race([undone, new Promise((resolve) => setTimeout(resolve, RESHAPE_WAIT_MS))]);
    // Restore the UI before awaiting best-effort cleanup of a potentially hung renderer.
    opts.publish({ t: "mode", tab: state.target.targetId, mode: "dom" });
    try {
      await stopAndRelease(state, stop);
    } catch (cause) {
      if (current(state, restoredGeneration)) report(cause);
    }
    await undone;
  };
  const ensureFirstFrame = (state: TabState, generation: number): Promise<void> => {
    if (!current(state, generation) || !state.screencasting || state.lastFrame || state.grab?.shown)
      return Promise.resolve();
    if (state.fallback?.generation === generation) return state.fallback.promise;
    clearFirstFrameTimer(state);
    const fallback = { generation, promise: Promise.resolve() };
    state.fallback = fallback;
    let retryFirstFrame = false;
    fallback.promise = (async () => {
      try {
        let viewport = state.hub.viewport;
        if (viewport === null) {
          const metrics = (await sendBounded(state, "Page.getLayoutMetrics")) as {
            cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
          };
          viewport = {
            w: frameDimension(metrics.cssLayoutViewport?.clientWidth, MAX_FRAME_SIDE),
            h: frameDimension(metrics.cssLayoutViewport?.clientHeight, MAX_FRAME_SIDE),
            dpr: 1,
          };
        }
        if (!current(state, generation) || state.hub.mode !== "px" || state.lastFrame) return;
        if (opts.standsStill?.(state.target.targetId)) {
          retryFirstFrame = true;
          return;
        }
        const w = frameDimension(viewport.w, MAX_FRAME_SIDE);
        const h = frameDimension(viewport.h, MAX_FRAME_SIDE);
        const dpr = Number.isFinite(viewport.dpr) && viewport.dpr > 0 ? viewport.dpr : 1;
        const taken = (await screenshot(state, {
          format: "jpeg",
          quality: FRAME_JPEG_QUALITY,
          fromSurface: true,
          captureBeyondViewport: false,
          ...screenshotArea(state, w, h, dpr),
        })) as { data?: unknown };
        if (!current(state, generation) || state.hub.mode !== "px" || state.lastFrame) return;
        if (state.hub.viewport !== null && state.hub.viewport !== viewport) {
          retryFirstFrame = true;
          return;
        }
        // Not yet: the new page is not back at its zoom, and is asked again once it is.
        if (state.heldFor) return;
        if (typeof taken.data !== "string" || taken.data.length === 0)
          throw new Error("Pixel first-frame capture returned no image");
        state.lastFrame = { t: "px", tab: state.target.targetId, data: taken.data, w, h };
        show(state.lastFrame);
      } catch (cause) {
        // A native frame arriving during the fallback wins; a late failed capture must not
        // replace a working screencast or alter a newly attached/navigation generation.
        if (opts.standsStill?.(state.target.targetId)) retryFirstFrame = true;
        else if (current(state, generation) && !state.lastFrame)
          await returnToDom(state, generation, cause);
      } finally {
        if (state.fallback === fallback) state.fallback = undefined;
        if (retryFirstFrame) watchFirstFrame(state, generation);
      }
    })();
    return fallback.promise;
  };
  const watchFirstFrame = (state: TabState, generation: number): void => {
    clearFirstFrameTimer(state);
    if (!current(state, generation) || state.lastFrame || state.grab?.shown) return;
    state.firstFrameTimer = setTimeout(() => {
      state.firstFrameTimer = undefined;
      if (current(state, generation)) void ensureFirstFrame(state, generation);
    }, firstFrameTimeoutMs);
    state.firstFrameTimer.unref?.();
  };

  const unsubscribeFrame = opts.browser.onSessionEvent(
    "Page.screencastFrame",
    (sessionId, event) => {
      const state = sessions.get(sessionId);
      if (disposed || state === undefined) return;

      // Ack independently of fan-out and mode state. A final frame can race stopScreencast;
      // failing to ack it is enough to wedge a later restart on some Chromium versions.
      void sendBounded(state, "Page.screencastFrameAck", { sessionId: event.sessionId }).catch(
        (error) => {
          if (current(state)) report(error);
        },
      );

      if (!state.screencasting) return;
      // The viewer's density can change while casting, for example on another monitor.
      if (
        state.hub.mode === "px" &&
        !state.zoomChanging &&
        zoomWanted(state) !== state.hub.pixelZoom
      ) {
        reapply(state);
      }
      // Taking a sharp frame can make Chromium repeat the same picture. It must not replace it.
      if (state.lastFrame && event.data === state.lastCastData) return;
      state.lastCastData = event.data;
      state.stats.captured++;
      const viewport = state.hub.viewport;
      const { deviceWidth, deviceHeight } = event.metadata;
      // What Chromium says of a picture is at times what the next one will be.
      const cast = jpegSize(event.data) ?? { width: deviceWidth, height: deviceHeight };
      const w = frameDimension(viewport?.w, deviceWidth);
      const h = frameDimension(viewport?.h, deviceHeight);
      // Of the size the page had before: the picture being taken now is the one to show. Or of a
      // browser window's own shape, into which Chromium puts a smaller page at times, for as long as
      // it likes: pictures are taken of the page then.
      const amiss = Math.abs((cast.height * w) / cast.width - h);
      if (amiss > h * OTHER_SHAPE) {
        if (event.data === state.lastOddData) return;
        state.lastOddData = event.data;
        opts.areas?.changed(state.target.targetId);
        takeNext(state);
        return;
      }
      if (state.sharpShot && amiss > 1) return;
      if (state.heldFor) {
        state.stats.dropped++;
        return;
      }
      state.lastFrame = { t: "px", tab: state.target.targetId, data: event.data, w, h };
      clearFirstFrameTimer(state);
      noteMotionFrame(state);
      if (videoWanted && !videoBroken && state.hub.mode === "px") {
        state.lastJpeg = Buffer.from(event.data, "base64");
        feedVideo(state, w, h);
      } else if (state.hub.mode === "px") {
        show(state.lastFrame);
      }
      // Retain one bounded latest frame for repeated mode requests on static pages.
      // ViewerConn still drops delivery to stalled viewers rather than queueing frames.
    },
  );

  const unsubscribeNavigation = opts.browser.onSessionEvent(
    "Page.frameNavigated",
    (sessionId, event) => {
      if (!event.frame.parentId) {
        const state = sessions.get(sessionId);
        if (state) {
          clearFirstFrameTimer(state);
          state.fallback = undefined;
          delete state.lastFrame;
          // A picture still starting goes on: capture belongs to the page, not to its document.
          if (state.hub.mode === "px" || !state.screencasting) state.generation++;
          if (state.screencasting && state.hub.mode === "px")
            watchFirstFrame(state, state.generation);
          // What kept one page from its zoom, as an error page of the browser's, is over with it.
          zoomBroken = false;
          if ((state.screencasting || state.hub.mode === "px") && state.hub.pixelZoom > 1) {
            const navigation = {};
            holdPicture(state, navigation);
            if (state.screencasting) void zoomNewPage(state, navigation);
          }
        }
      }
    },
  );

  const applyMode = async (
    state: TabState,
    mode: "dom" | "px",
    qualityChanged = false,
  ): Promise<void> => {
    if (!current(state)) return;
    if (mode === "px" && !inFront(state)) {
      if (!state.screencasting) stopQuietly(state, false);
      return;
    }
    if (mode === "dom") {
      if (state.screencasting || state.hub.mode === "px" || state.pixelLease)
        await returnToDom(state, state.generation);
      else await endGrab(state);
      return;
    }
    // A queued retry may follow a failed transition that released its first lease.
    if (!acquirePixel(state)) {
      opts.publish({ t: "mode", tab: state.target.targetId, mode: "dom" });
      return;
    }

    const starting = !state.screencasting || state.hub.mode !== "px";
    /** Back from behind another tab, in the shape its picture had. */
    const back = !state.screencasting && state.hub.mode === "px";
    const generation = starting ? ++state.generation : state.generation;
    void sendBounded(state, "Page.bringToFront").catch((error) => {
      if (current(state, generation)) report(error);
    });
    if (starting) {
      zoomBroken = false;
      if (!back) state.beganBusy = isBusy(opts.busy?.() ?? null);
      clearFirstFrameTimer(state);
      state.fallback = undefined;
      delete state.lastFrame;
      state.screencasting = true;
      // Keep the DOM lane available until capture starts.
      if (!back) state.hub.mode = "dom";
    }
    if (starting || qualityChanged) {
      if (back && state.heldFor) void zoomNewPage(state, state.heldFor);
      try {
        await sized(state);
        if (!current(state, generation)) return;
        if (!starting) {
          // Changing quality restarts capture while the viewer keeps the last picture.
          stopVideo(state);
          await sendBounded(state, "Page.stopScreencast");
          if (!current(state, generation)) return;
        }
        await beginCapture(state);
      } catch (error) {
        await returnToDom(state, generation, error);
        return;
      }
      // Page mode was chosen meanwhile, and is next.
      if (!current(state, generation) || chosen === "dom") return;
    }

    state.hub.mode = "px";
    opts.publish({ t: "mode", tab: state.target.targetId, mode: "px" });
    opts.areas?.begin(state.target.targetId);
    // A first frame can precede startScreencast's acknowledgement. Publish it after the mode.
    if (state.lastFrame) show(state.lastFrame);
    else if (starting && !back) watchFirstFrame(state, generation);
    else void ensureFirstFrame(state, generation);
    if (!starting && (!qualityChanged || !state.grab?.shown)) restartVideo(state);
  };

  /** Changes a tab's mode after what is under way there. */
  const change = (
    state: TabState,
    mode: ModeMsg["mode"],
    qualityChanged = false,
  ): Promise<void> => {
    // Reserve before yielding to a per-tab Promise queue so two runtimes cannot both start.
    if (mode === "px" && !acquirePixel(state)) {
      opts.publish({ t: "mode", tab: state.target.targetId, mode: "dom" });
      return Promise.resolve();
    }
    const { queueGeneration } = state;
    const operation = state.queue.then(async () => {
      if (!current(state) || state.queueGeneration !== queueGeneration) return;
      await applyMode(state, mode, qualityChanged);
    });
    // Preserve serialization after a failed CDP command without hiding that failure from the
    // caller that requested this particular transition.
    state.queue = operation.catch(() => undefined);
    return operation;
  };
  /** Brings every tab to what was chosen: the one in front into the picture, the others out of it. */
  const movePicture = async (): Promise<void> => {
    const behind = [...tabs.values()].filter((state) => !inFront(state));
    if (chosen === "px")
      for (const state of behind)
        if (state.screencasting) await (state.queue = state.queue.then(() => stepAside(state)));
    const next = tabs.get(front!);
    if (next && !(chosen === "px" && next.screencasting)) await change(next, chosen);
    // Nobody waits for these to get their size back, which takes long where a page hangs.
    if (chosen === "dom") for (const state of behind) change(state, "dom").catch(reportFor(state));
  };
  const inMove = (task: () => Promise<unknown>): Promise<void> => {
    const turn = (moving ?? Promise.resolve())
      .then(task)
      .catch(report)
      .then(() => {
        if (moving === turn) moving = undefined;
      });
    return (moving = turn);
  };

  opts.browser.onDetached((target) => {
    if (target.type !== "page") return;
    const state = tabs.get(target.targetId);
    if (state?.target.sessionId !== target.sessionId) return;
    tabs.delete(target.targetId);
    sessions.delete(target.sessionId);
    const stopped = stopAndRelease(state, invalidate(state)).catch(() => undefined);
    // The next tab's picture needs the place on the display, and perhaps the window.
    const ended = Promise.all([stopped, endGrab(state)]);
    void inMove(() => ended);
  });

  opts.browser.onAttached((target) => {
    if (disposed || target.type !== "page") return;
    const hub = opts.hubFor(target.targetId);
    if (hub === undefined) return;
    const previous = tabs.get(target.targetId);
    if (previous?.target.sessionId === target.sessionId) return;
    if (previous !== undefined) {
      sessions.delete(previous.target.sessionId);
      stopQuietly(previous, invalidate(previous));
      void endGrab(previous);
    }
    const state: TabState = {
      target,
      hub,
      screencasting: false,
      beganBusy: false,
      generation: 0,
      queueGeneration: 0,
      queue: Promise.resolve(),
      sharpBackoffMs: SHARP_MIN_INTERVAL_MS / 2,
      sharpNotBefore: 0,
      lastSharpInputAt: 0,
      lastFrameAt: 0,
      lastSharpAt: 0,
      videoSeq: 0,
      stats: { captured: 0, encoded: 0, dropped: 0 },
      frameCount: 0,
    };
    tabs.set(target.targetId, state);
    sessions.set(target.sessionId, state);
  });

  const statsTimer = setInterval(() => {
    for (const state of tabs.values()) {
      const { captured, encoded, dropped } = state.stats;
      state.stats = { captured: 0, encoded: 0, dropped: 0 };
      if (state.hub.mode !== "px" || (!state.video && !state.jpeg)) continue;
      opts.publish({
        t: "px-stats",
        tab: state.target.targetId,
        captureFps: captured,
        encodeFps: encoded,
        dropFps: dropped,
      });
    }
  }, STATS_INTERVAL_MS);
  statsTimer.unref?.();

  const checkGrab = (state: TabState): void => {
    if (!state.screencasting || state.hub.mode !== "px" || state.zoomChanging) return;
    if (opts.seen?.() === false) return;
    const { video } = state;
    const shown = state.grab?.shown;
    if (!shown) {
      // A slot came free, or this tab now has the viewport it needs to use one.
      if (canGrab(state) && opts.grab!.available()) reapply(state);
      return;
    }
    const viewport = state.hub.viewport;
    if (
      !canGrab(state) ||
      viewport!.w !== shown.w ||
      viewport!.h !== shown.h ||
      zoomWanted(state) !== shown.zoom ||
      fullColour(state) !== shown.fullColour
    ) {
      reapply(state);
      return;
    }
    if (video?.lost && !opts.backlogged?.()) restartVideo(state);
    if (state.grabChecking) return;
    state.grabChecking = true;
    void opts
      .grab!.window.keepOnTop(state.target.targetId)
      .catch(report)
      .finally(() => {
        state.grabChecking = false;
      });
  };
  const grabTimer = opts.grab
    ? setInterval(() => {
        for (const state of tabs.values()) checkGrab(state);
      }, GRAB_CHECK_MS)
    : undefined;
  grabTimer?.unref?.();

  return {
    handle(msg) {
      if (!tabs.has(msg.tab)) return Promise.reject(new Error(`unknown screencast tab ${msg.tab}`));
      if (!tabs.has(front!)) front = msg.tab;
      const apply = () => {
        chosen = msg.mode;
        // Untrusted wire value: anything unknown leaves the current one in place.
        const requested =
          msg.quality === "sharp" || msg.quality === "balanced" ? msg.quality : quality;
        const videoRequested =
          msg.mode === "px" && msg.video !== undefined ? msg.video : videoWanted;
        const fullColourRequested =
          msg.mode === "px" && msg.video !== undefined ? msg.fullColour === true : fullColourWanted;
        const qualityChanged =
          requested !== quality ||
          videoRequested !== videoWanted ||
          fullColourRequested !== fullColourWanted;
        quality = requested;
        videoWanted = videoRequested;
        fullColourWanted = fullColourRequested;
        // Also the others then give up the shape they kept for the picture.
        if (msg.mode === "dom") return inMove(movePicture);
        const enter = () => {
          const state = tabs.get(front!);
          return state && chosen === "px" ? change(state, "px", qualityChanged) : Promise.resolve();
        };
        // There is one place for the picture, and a tab before may still be on its way out of it.
        const leaving = [...tabs.values()].filter((state) => !inFront(state) && state.pixelLease);
        if (leaving.length === 0) return enter();
        return Promise.all(leaving.map(({ queue }) => queue)).then(enter);
      };
      // A picture on its way to another tab need not begin there.
      if (msg.mode === "dom") chosen = "dom";
      return moving === undefined ? apply() : moving.then(apply);
    },
    front(tabId) {
      if (front === tabId) return;
      front = tabId;
      void inMove(movePicture);
    },
    reset(tabId) {
      const state = tabs.get(tabId);
      if (state === undefined || !current(state)) return;
      state.queueGeneration++;
      state.queue = Promise.resolve();
      // returnToDom clears local state and publishes synchronously, before its bounded stop.
      void returnToDom(state, state.generation, undefined, true).catch(report);
    },
    resized(tabId) {
      const state = tabs.get(tabId);
      state?.onSized?.();
      if (state === undefined || !current(state) || state.hub.mode !== "px" || state.grab) return;
      if (zoomWanted(state) !== state.hub.pixelZoom) reapply(state);
      // The encoder is not to start again with the picture before.
      delete state.lastJpeg;
      // Chromium often casts no picture of a page that takes a size and stands still in it.
      takeNext(state);
    },
    requestKeyframe(tabId) {
      const state = tabs.get(tabId);
      if (state && current(state) && state.hub.mode === "px") restartVideo(state);
    },
    seenChanged() {
      for (const state of tabs.values()) {
        if (state.hub.mode !== "px" || !state.screencasting) continue;
        const jpegGrab = state.grab?.shown !== undefined && (!videoWanted || videoBroken);
        if (opts.seen?.() === false) stopVideo(state);
        else if (jpegGrab) reapply(state);
        else if (videoWanted && !videoBroken) restartVideo(state);
        else if (state.lastFrame) show(state.lastFrame);
      }
    },
    modeFor(tabId) {
      return tabs.get(tabId)?.hub.mode;
    },
    async zoomed(tabId) {
      const state = tabs.get(tabId);
      while (state?.screencasting && (state.heldFor || state.isZooming))
        await new Promise((resolve) => setTimeout(resolve, ZOOM_RETRY_MS));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(statsTimer);
      clearInterval(grabTimer);
      unsubscribeFrame();
      unsubscribeNavigation();
      for (const state of tabs.values()) {
        stopQuietly(state, invalidate(state));
        void endGrab(state);
      }
      tabs.clear();
      sessions.clear();
    },
  };
}

/** The encoder needs even sides. Losing the odd row costs less than scaling every line. */
function grabSize(w: number, h: number, zoom: number): { width: number; height: number } {
  return {
    width: Math.floor((w * zoom) / 2) * 2,
    height: Math.floor((h * zoom) / 2) * 2,
  };
}

/** The size that a JPEG (base64) says of itself in its first segments. */
export function jpegSize(data: string): { width: number; height: number } | undefined {
  const bytes = Buffer.from(data.slice(0, 8_192), "base64");
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff;) {
    const kind = bytes[at + 1]!;
    // Baseline or progressive.
    if (kind >= 0xc0 && kind <= 0xc2)
      return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return undefined;
}

function frameDimension(preferred: number | undefined, fallback: number): number {
  const value = preferred !== undefined && Number.isFinite(preferred) ? preferred : fallback;
  return Math.min(10000, Math.max(1, Math.round(value)));
}

function checkedTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new TypeError("Pixel timeouts must be positive integers");
  return value;
}
