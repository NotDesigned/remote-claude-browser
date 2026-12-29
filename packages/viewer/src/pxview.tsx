/**
 * Pixel fallback view.
 *
 * A canvas over page mode's own copy of the page, which goes on below it: a scroll shows that where no
 * picture has come yet (px-under.ts), and it is there at once when the picture ends.
 */
import { createHandScroll } from "./px-hand";
import { createPictureHoles, type PictureHoles } from "./px-holes";
import { createPictureScroll, type PictureScroll, type PictureScrollOptions } from "./px-scroll";
import { createVideoStream, videoOption, type VideoStream } from "./px-video";
import { GRID_COLUMNS, changedTiles, type TileGrid } from "./px-tiles";
import type { Box, Down, TabId, SocketUp } from "@mirror/protocol";
import { attachPxKeyboard, type PxKeyboard } from "./px-ime";
import { frameTransform } from "./input/keyboard-reveal";
import { createTouchMouseFilter, MOVE_INTERVAL_MS } from "./input/pointer";
import { scrollCandidates } from "./input/wheel";
import {
  pointerMessage,
  type ModifierKeys,
  type PointerFields,
  type PointerMessage,
} from "./input/encode";

type ModeMessage = Extract<Down, { t: "mode" }>;
type PxFrame = Extract<Down, { t: "px" }>;
type VideoMessage = Extract<Down, { t: "vid-cfg" | "vid" }>;
type ScrollMessage = Extract<Down, { t: "px-areas" | "px-asked" | "px-scrolled" }>;
type AreasMessage = Extract<Down, { t: "px-areas" }>;

/** How many tabs left in the picture keep their last one, each some megabytes. */
const KEPT_PICTURES = 4;
/** After so long without a picture the page has come to rest: a caret in it blinks twice as often. */
const STILL_MS = 1_000;

export interface PxViewOptions {
  container: HTMLElement;
  send(message: SocketUp): void;
  /** Whether this viewer's input reaches the page now. */
  canInput?(): boolean;
  under?: PictureScrollOptions["under"];
  ahead?: PictureScrollOptions["ahead"];
  /**
   * A press on the picture is about to go to the page: what is typed in a field seen through it goes
   * first. True when typing goes on there, and the hidden field is not to take over.
   */
  beforePress?(point: { x: number; y: number }): boolean;
  /** Files that are pasted while the picture has the focus. */
  onPasteFiles?(tab: TabId, files: File[]): void;
  createImage?: () => HTMLImageElement;
  /** A picture reached the canvas. */
  onPaint?(): void;
  /** Calls back once nobody waits for this browser. */
  calm?(work: () => void): void;
}

export interface PxView {
  handle(message: ModeMessage | PxFrame | VideoMessage | ScrollMessage): void;
  selectTab(tab: TabId): void;
  /** The picture that is seen, which may be the last one of a tab that is back. */
  getCanvas(): HTMLCanvasElement | null;
  /** Cuts these boxes out of it, and none of those before: the page under it is seen and pressed there. */
  cut(holes: readonly Box[]): void;
  /** What the page in a tab's picture said last of what scrolls there, and of its fields. */
  said(tab: TabId): AreasMessage | undefined;
  /** The hidden field that takes the picture's keys. */
  keyboard(): PxKeyboard | null;
  /** Page mode's copy under the picture is another, or laid out anew: its place is to be found again. */
  copied(): void;
  /** Whether a hand is on the picture, or what it scrolled has not come to rest. */
  busy(): boolean;
  /** The box that it is in has another size. */
  resized(): void;
  /**
   * A wheel, or a finger that scrolls, over a document seen through the picture scrolls the picture,
   * unless something there that `scrolls` by itself can still go that way.
   */
  passScrolls(doc: Document, scrolls: (scroller: Element) => boolean): () => void;
  destroy(): void;
}

interface Seen {
  canvas: HTMLCanvasElement;
  holes: PictureHoles;
}

interface PixelSurface extends Seen {
  painter: ReturnType<typeof createPxFramePainter>;
  scroll: PictureScroll;
  input?: ReturnType<typeof attachPxInput>;
}

export function createPxView(options: PxViewOptions): PxView {
  const modes = new Map<TabId, "dom" | "px">();
  let activeTab: TabId | null = null;
  let surface: PixelSurface | null = null;
  let video: VideoStream | null = null;
  let destroyed = false;
  /** Of each tab's page: it can be told before the first picture comes. */
  const said = new Map<TabId, AreasMessage>();
  /** The last pictures of tabs that were left, the oldest first: one is there at once on return. */
  const kept = new Map<TabId, Seen>();
  /** How many video frames have come. */
  let frames = 0;

  const inView = (): Seen | null =>
    surface?.input ? surface : (activeTab !== null && kept.get(activeTab)) || null;
  const shown = () => inView()?.canvas ?? null;
  const add = ({ canvas, holes }: Seen) => options.container.append(canvas, holes.glass);
  const remove = ({ canvas, holes }: Seen) => {
    canvas.remove();
    holes.glass.remove();
  };
  const forget = (tab: TabId) => {
    const last = kept.get(tab);
    if (last) remove(last);
    kept.delete(tab);
  };

  const reset = () => {
    video?.close();
    video = null;
    if (surface === null) return;
    surface.painter.dispose();
    surface.input?.detach();
    surface.scroll.dispose();
    remove(surface);
    surface = null;
  };

  /** One that is of the page in another width, as before a phone was turned, is not the page's place. */
  const compareWidth = () => {
    const canvas = shown();
    if (canvas === null) return;
    const off = logicalSize(canvas).width - options.container.clientWidth;
    if (Math.abs(off) > 1) canvas.dataset.otherWidth = "";
    else delete canvas.dataset.otherWidth;
  };

  /** The next hand finds the copy in its place, unless pictures go on coming until then. */
  let preparing: ReturnType<typeof setTimeout> | undefined;
  const prepareSoon = () => {
    clearTimeout(preparing);
    if (options.calm)
      preparing = setTimeout(() => options.calm!(() => surface?.scroll.prepare()), STILL_MS);
  };

  const painted = (tab: TabId, view: PixelSurface) => {
    if (view.input === undefined) {
      add(view);
      forget(tab);
      view.input = attachPxInput({
        canvas: view.canvas,
        glass: view.holes.glass,
        scroll: view.scroll,
        tab,
        send: options.send,
        beforePress: options.beforePress,
        onPasteFiles: options.onPasteFiles,
      });
    }
    compareWidth();
    options.onPaint?.();
    prepareSoon();
  };
  const prepareSurface = (tab: TabId): PixelSurface => {
    if (surface !== null) return surface;
    const canvas = options.container.ownerDocument.createElement("canvas");
    canvas.className = "px-canvas";
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", "Pixel browser view");
    const holes = createPictureHoles(canvas, () => scroll.on());
    const scroll = createCanvasScroll(canvas, holes, options);
    const painter = createPxFramePainter(options.createImage);
    const view: PixelSurface = { canvas, holes, painter, scroll };
    scroll.areas(said.get(tab)?.areas ?? []);
    surface = view;
    return view;
  };

  /**
   * The picture of a still page comes as a file of its own beside the video, and neither decoder waits
   * for the other. It is shown after the frames that came before it. When some that came after it have
   * overtaken it, the page may have scrolled since.
   */
  const showFile = (message: PxFrame) => {
    const view = prepareSurface(message.tab);
    const before = frames;
    const show = (picture: Picture) => {
      if (frames > before && view.scroll.on()) return;
      showPicture(view, picture);
      painted(message.tab, view);
    };
    const decode = () => view.painter.enqueue(message, show);
    if (video === null) decode();
    else video.afterFrames(decode);
  };

  const videoStream = (tab: TabId): VideoStream =>
    (video ??= createVideoStream({
      onFrame(frame, w, h) {
        try {
          const view = prepareSurface(tab);
          showPicture(view, {
            source: frame,
            width: frame.displayWidth,
            height: frame.displayHeight,
            logicalWidth: w,
            logicalHeight: h,
            sharp: false,
          });
          painted(tab, view);
        } finally {
          frame.close();
        }
      },
      requestKeyframe: () => options.send({ t: "vid-key", tab }),
      onUnusable: () => options.send({ t: "mode", tab, mode: "px", ...videoOption() }),
    }));

  return {
    handle(message) {
      if (destroyed) return;
      if (message.t === "mode") {
        modes.set(message.tab, message.mode);
        if (message.mode === "dom") {
          said.delete(message.tab);
          forget(message.tab);
        }
        if (message.tab !== activeTab) return;
        if (message.mode === "dom") reset();
        else if (videoOption().video) videoStream(message.tab).needKeyframe();
        return;
      }
      if (message.t === "px-areas") said.set(message.tab, message);
      if (message.t === "px-areas" || message.t === "px-asked" || message.t === "px-scrolled") {
        if (message.tab !== activeTab || surface === null) return;
        const { scroll, painter } = surface;
        if (message.t === "px-scrolled" && message.shown !== true)
          return scroll.taken(message.n, false);
        const take = () => {
          if (message.t === "px-areas") scroll.areas(message.areas);
          else if (message.t === "px-scrolled") scroll.taken(message.n, true);
          else if (message.answered) scroll.answered();
          else scroll.asked();
        };
        // It is about the pictures that have come, but these may still be in a decoder.
        const files = () => painter.afterFrames(take);
        if (video === null) files();
        else video.afterFrames(files);
        return;
      }
      if (message.tab !== activeTab || modes.get(message.tab) !== "px") return;
      if (message.t === "vid-cfg") videoStream(message.tab).configure(message);
      else if (message.t === "vid") {
        frames++;
        videoStream(message.tab).decode(message);
      } else showFile(message);
    },
    selectTab(tab) {
      if (destroyed || tab === activeTab) return;
      if (activeTab !== null) {
        const last = kept.get(activeTab);
        if (last) remove(last);
        if (surface?.input && modes.get(activeTab) === "px")
          kept.set(activeTab, { canvas: surface.canvas, holes: surface.holes });
      }
      for (const oldest of kept.keys()) if (kept.size > KEPT_PICTURES) kept.delete(oldest);
      reset();
      activeTab = tab;
      const last = kept.get(tab);
      if (last) add(last);
      // The phone may have been turned since.
      compareWidth();
    },
    resized: compareWidth,
    getCanvas: shown,
    cut: (holes) => inView()?.holes.cut(holes),
    said: (tab) => said.get(tab),
    keyboard: () => surface?.input?.keyboard ?? null,
    busy: () => surface?.input !== undefined && (surface.input.hand.on() || surface.scroll.on()),
    passScrolls: (doc, scrolls) =>
      passScrolls(
        doc,
        options.container.ownerDocument,
        scrolls,
        () => surface?.input ?? (shown() === null ? null : ONLY_SEEN),
      ),
    copied: prepareSoon,
    destroy() {
      destroyed = true;
      clearTimeout(preparing);
      reset();
      if (activeTab !== null) forget(activeTab);
      modes.clear();
      said.clear();
    },
  };
}

/** One picture as it came, and the size of the page it shows. */
interface Picture {
  source: CanvasImageSource;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  sharp: boolean;
}

/** One decoder keeps making progress while only the newest waiting frame is retained. */
function createPxFramePainter(createImage: () => HTMLImageElement = () => new Image()) {
  let disposed = false;
  let pending: { frame: PxFrame; show: (picture: Picture) => void } | null = null;
  let active: { cancel: () => void } | null = null;
  let idle: (() => void)[] = [];

  const drain = () => {
    if (active === null && pending === null) {
      const waiting = idle;
      idle = [];
      for (const callback of waiting) callback();
    }
    if (disposed || active !== null || pending === null) return;
    const { frame, show } = pending;
    pending = null;
    const decoding = { cancel: () => {} };
    active = decoding;
    decoding.cancel = decodePxFrame(frame, createImage, show, () => {
      if (active !== decoding) return;
      active = null;
      drain();
    });
  };

  return {
    enqueue(frame: PxFrame, show: (picture: Picture) => void) {
      if (disposed) return;
      pending = { frame, show };
      drain();
    },
    /** Calls back once the frames that came so far are shown. */
    afterFrames(callback: () => void) {
      idle.push(callback);
      drain();
    },
    dispose() {
      disposed = true;
      pending = null;
      idle = [];
      active?.cancel();
      active = null;
    },
  };
}

const logicalSizes = new WeakMap<HTMLCanvasElement, { width: number; height: number }>();
const sharpGrids = new WeakMap<HTMLCanvasElement, TileGrid>();
const samplers = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>();
/** The last picture a sharp one was patched from, as it came. */
const patches = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>();

/** The page's size in CSS pixels, which pointer coordinates are expressed in. */
function logicalSize(canvas: HTMLCanvasElement): { width: number; height: number } {
  return logicalSizes.get(canvas) ?? { width: canvas.width, height: canvas.height };
}

function pictureGrid(
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  width: number,
  height: number,
): TileGrid | null {
  try {
    const columns = GRID_COLUMNS;
    const rows = Math.max(1, Math.round((columns * height) / width));
    let small = samplers.get(canvas);
    if (small === undefined) {
      small = canvas.ownerDocument.createElement("canvas");
      samplers.set(canvas, small);
    }
    if (small.width !== columns) small.width = columns;
    if (small.height !== rows) small.height = rows;
    const context = small.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(source, 0, 0, columns, rows);
    return { columns, rows, pixels: context.getImageData(0, 0, columns, rows).data };
  } catch {
    return null;
  }
}

/** The scroll that moves this canvas's picture, and shows its last one plainly when it is over. */
function createCanvasScroll(
  canvas: HTMLCanvasElement,
  holes: PictureHoles,
  { canInput: enabled = () => true, under, ahead }: PxViewOptions,
): PictureScroll {
  return createPictureScroll({
    canvas,
    whole: holes.whole,
    drawn: holes.moved,
    size: () => logicalSize(canvas),
    enabled,
    ...(under && { under }),
    ...(ahead && { ahead }),
    rest(picture) {
      const { width, height } = logicalSize(canvas);
      const last = {
        source: picture,
        width: picture.width,
        height: picture.height,
        logicalWidth: width,
        logicalHeight: height,
        sharp: sharpPictures.has(canvas),
      };
      paintPicture(canvas, holes.whole(), last);
      holes.drawn();
    },
  });
}

/** The canvases whose newest picture is a sharp one. */
const sharpPictures = new WeakSet<HTMLCanvasElement>();

/**
 * How many of the screen's pixels each CSS pixel of a picture has, when the picture has one for every
 * one of them; null for one that is not as dense as the screen. The page may end within a pixel, and
 * the encoder takes no odd sizes, so it can be up to two short.
 */
function screenDensity(
  canvas: HTMLCanvasElement,
  page: { width: number; height: number },
  picture: { width: number; height: number },
): number | null {
  const density = canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1;
  const near = (pixels: number, side: number) => Math.abs(pixels - side * density) < 2;
  return near(picture.width, page.width) && near(picture.height, page.height) ? density : null;
}

/** A picture goes where the hand has moved the page, or, with none on it, is simply shown. */
function showPicture({ canvas, holes, scroll }: PixelSurface, picture: Picture): void {
  const { width, height } = picture;
  const page = {
    width: positiveDimension(picture.logicalWidth),
    height: positiveDimension(picture.logicalHeight),
  };
  const density = screenDensity(canvas, page, picture);
  logicalSizes.set(
    canvas,
    density === null ? page : { width: width / density, height: height / density },
  );
  if (picture.sharp) sharpPictures.add(canvas);
  else sharpPictures.delete(canvas);
  if (scroll.picture(picture.source, width, height)) sharpGrids.delete(canvas);
  else {
    paintPicture(canvas, holes.whole(), picture);
    holes.drawn();
  }
  // Pixel for pixel: stretched over the box, all its text would blur for that last pixel or two.
  const shown = screenDensity(canvas, page, canvas);
  canvas.style.width = shown === null ? "" : `${canvas.width / shown}px`;
  holes.fit();
}

/**
 * Draws one picture. The canvas holds every device pixel received, while page coordinates stay in
 * `logicalWidth`/`logicalHeight`. Moving frames stop at CSS pixels and a still page's sharp frame has
 * every device pixel, so the larger canvas stays while the two show the same page shape. `whole`: where
 * it is drawn, which is not on the canvas itself where that has holes.
 */
function paintPicture(
  canvas: HTMLCanvasElement,
  whole: HTMLCanvasElement,
  { source, width, height, sharp }: Picture,
): void {
  const context = whole.getContext("2d");
  if (context === null) return;
  const sameShape =
    whole.height > 0 && Math.abs(whole.width / whole.height - width / height) < 0.01;
  const previous = sameShape ? sharpGrids.get(canvas) : undefined;
  const grid = previous || sharp ? pictureGrid(canvas, source, width, height) : null;
  // Any frame below the canvas's resolution patches it rather than replacing it.
  const lowerResolution = !sharp || width < whole.width;
  const tiles =
    lowerResolution && previous && grid
      ? changedTiles(previous, grid, (grid.columns * grid.rows) / 4)
      : null;
  if (tiles && grid) {
    // A small change, such as a blinking caret, leaves the sharp picture around it intact.
    // One copy for all of them: a video frame has its colours converted each time it is drawn.
    const patch = patches.get(canvas) ?? canvas.ownerDocument.createElement("canvas");
    patches.set(canvas, patch);
    if (patch.width !== width) patch.width = width;
    if (patch.height !== height) patch.height = height;
    patch.getContext("2d")?.drawImage(source, 0, 0, width, height);
    const tileWidth = whole.width / grid.columns;
    const tileHeight = whole.height / grid.rows;
    const toSource = width / whole.width;
    for (const { column, row } of tiles) {
      const x = Math.floor(column * tileWidth);
      const y = Math.floor(row * tileHeight);
      const w = Math.ceil(tileWidth);
      const h = Math.ceil(tileHeight);
      context.drawImage(patch, x * toSource, y * toSource, w * toSource, h * toSource, x, y, w, h);
    }
    sharpGrids.set(canvas, grid);
    return;
  }
  if (whole.width !== width) whole.width = width;
  if (whole.height !== height) whole.height = height;
  context.drawImage(source, 0, 0, width, height);
  if (sharp && grid) sharpGrids.set(canvas, grid);
  else sharpGrids.delete(canvas);
}

function decodePxFrame(
  frame: PxFrame,
  createImage: () => HTMLImageElement,
  show: (picture: Picture) => void,
  settled: () => void,
): () => void {
  const image = createImage();
  let live = true;
  // Binary frames arrive as a JPEG Blob; JSON frames as base64 or a data: URL.
  const objectUrl = typeof frame.data === "string" ? null : URL.createObjectURL(frame.data);
  const cancel = () => {
    live = false;
    image.onload = null;
    image.onerror = null;
    if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
  };
  const complete = () => {
    if (!live) return;
    cancel();
    settled();
  };
  image.onload = () => {
    if (!live) return;
    try {
      // Resizing clears the canvas, even when assigned its current dimensions. Keep the last
      // painted frame until a replacement is decoded, then resize and draw in the same task.
      show({
        source: image,
        width: positiveDimension(image.naturalWidth || frame.w),
        height: positiveDimension(image.naturalHeight || frame.h),
        logicalWidth: frame.w,
        logicalHeight: frame.h,
        sharp: frame.sharp === true,
      });
    } finally {
      complete();
    }
  };
  image.onerror = complete;
  image.src =
    objectUrl ??
    (typeof frame.data === "string" && frame.data.startsWith("data:")
      ? frame.data
      : `data:image/jpeg;base64,${frame.data as string}`);
  return cancel;
}

interface PxInputOptions {
  canvas: HTMLCanvasElement;
  /** Over the canvas, and takes what a hand does to it. */
  glass: HTMLElement;
  scroll: PictureScroll;
  tab: TabId;
  send(message: SocketUp): void;
  beforePress?: PxViewOptions["beforePress"];
  onPasteFiles?: PxViewOptions["onPasteFiles"];
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

const NO_BUTTON = { button: 0, buttons: 0, detail: 1 };

type PxPointerEvent = Pick<MouseEvent, "clientX" | "clientY"> & PointerFields;

/** What of an event says where it is. */
type Place = Pick<MouseEvent, "clientX" | "clientY">;

/** Attach input directly to the picture; nodeId=-1 is the frozen wire's node-less sentinel. */
function attachPxInput(options: PxInputOptions) {
  const now = options.now ?? Date.now;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  let lastMoveAt = Number.NEGATIVE_INFINITY;
  let trailing: MouseEvent | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const keyboard = attachPxKeyboard(options);
  const mouseFilter = createTouchMouseFilter(now);
  const page = options.canvas.ownerDocument;
  const { scroll } = options;
  let dragging = false;

  const sendPointer = (event: PxPointerEvent, kind: PointerMessage["kind"], n?: number) => {
    const { vx, vy } = rawCanvasPoint(options.canvas, event);
    options.send({
      ...pointerMessage(options.tab, kind, { nodeId: -1, rx: 0, ry: 0, vx, vy }, event, 3),
      ...(n === undefined ? {} : { n }),
    });
  };
  const flushMove = () => {
    timer = null;
    const event = trailing;
    trailing = null;
    if (event === null) return;
    lastMoveAt = now();
    sendPointer(event, "move");
  };
  /** A press or release acts where the page last saw the pointer, so the page must be told first. */
  const sendPendingMove = () => {
    if (timer !== null) cancel(timer);
    flushMove();
  };
  const takePress = (at: Place) => {
    keyboard.flush();
    const { vx, vy } = rawCanvasPoint(options.canvas, at);
    if (options.beforePress?.({ x: vx, y: vy }) !== true) keyboard.focus(at);
  };
  const onMove = (event: MouseEvent) => {
    if (!event.isTrusted || mouseFilter.ignore(event)) return;
    const elapsed = now() - lastMoveAt;
    if (elapsed >= MOVE_INTERVAL_MS) {
      if (timer !== null) cancel(timer);
      timer = null;
      trailing = null;
      lastMoveAt = now();
      sendPointer(event, "move");
    } else {
      trailing = event;
      if (timer === null) timer = schedule(flushMove, MOVE_INTERVAL_MS - elapsed);
    }
  };
  const onDown = (event: MouseEvent) => {
    if (!event.isTrusted || mouseFilter.ignore(event)) return;
    event.preventDefault();
    takePress(event);
    sendPendingMove();
    sendPointer(event, "down");
    // The button can come up anywhere, and the page should keep following until it does.
    if (!dragging) {
      dragging = true;
      page.addEventListener("mousemove", onDragMove);
    }
  };
  const onDragMove = (event: MouseEvent) => {
    if (event.target !== options.glass) onMove(event);
  };
  const stopDragging = () => {
    dragging = false;
    page.removeEventListener("mousemove", onDragMove);
  };
  const onUp = (event: MouseEvent) => {
    if (!event.isTrusted || mouseFilter.ignore(event)) return;
    const wasDragging = dragging;
    if (event.buttons === 0) stopDragging();
    if (event.target !== options.glass && !wasDragging) return;
    sendPendingMove();
    sendPointer(event, "up");
  };
  const onWheel = (event: WheelEvent) => {
    if (!event.isTrusted) return;
    event.preventDefault();
    wheel(event, event, event.timeStamp);
  };
  const wheel = (event: WheelEvent, at: Place, time?: number) => {
    sendPendingMove();
    // With a modifier a wheel zooms, or goes sideways.
    const plain = !event.ctrlKey && !event.metaKey && !event.shiftKey;
    hand.wheel(pointOf(at), event.deltaX, event.deltaY, plain, event, time);
  };
  const onContextMenu = (event: MouseEvent) => {
    if (event.isTrusted) event.preventDefault();
  };
  const hand = createHandScroll<ModifierKeys>({
    scroll,
    boxes() {
      const { width, height } = options.canvas.getBoundingClientRect();
      return { page: logicalSize(options.canvas), shown: { width, height } };
    },
    toPage({ x, y }) {
      const { vx, vy } = rawCanvasPoint(options.canvas, { clientX: x, clientY: y });
      return { x: vx, y: vy };
    },
    tell({ x, y }, deltaX, deltaY, n, { altKey, ctrlKey, metaKey, shiftKey }) {
      const keys = { altKey, ctrlKey, metaKey, shiftKey };
      const wheel = { ...NO_BUTTON, clientX: x, clientY: y, ...keys, deltaX, deltaY };
      sendPointer(wheel, "wheel", n);
    },
  });
  const pointOf = ({ clientX, clientY }: Place) => ({ x: clientX, y: clientY });
  /** One finger on the picture; `stopping` when it was put down on a scroll that was gliding. */
  let touch: { stopping: boolean } | null = null;
  const onTouchStart = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    touch = null;
    if (event.touches.length !== 1) return hand.stop();
    const point = event.touches[0]!;
    mouseFilter.touch(point);
    touch = { stopping: hand.down(pointOf(point), event, event.timeStamp) };
    event.preventDefault();
  };
  const onTouchMove = (event: TouchEvent) => {
    if (!event.isTrusted || touch === null) return;
    if (event.touches.length !== 1) {
      touch = null;
      hand.stop();
      return;
    }
    const point = event.touches[0]!;
    mouseFilter.touch(point);
    event.preventDefault();
    hand.move(pointOf(point), event, event.timeStamp);
  };
  const onTouchEnd = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    const current = touch;
    touch = null;
    const point = event.changedTouches[0];
    if (point) mouseFilter.touch(point);
    if (current === null || !point) return;
    event.preventDefault();
    if (hand.up(pointOf(point), event) || current.stopping) return;
    takePress(point);
    const pointer = {
      ...NO_BUTTON,
      clientX: point.clientX,
      clientY: point.clientY,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    };
    sendPointer(pointer, "move");
    sendPointer({ ...pointer, buttons: 1 }, "down");
    sendPointer(pointer, "up");
  };
  const onTouchCancel = (event: TouchEvent) => {
    if (!event.isTrusted) return;
    if (event.changedTouches[0]) mouseFilter.touch(event.changedTouches[0]);
    touch = null;
    hand.stop();
  };

  options.glass.addEventListener("mousemove", onMove);
  options.glass.addEventListener("mousedown", onDown);
  // Not on the glass alone: a selection often ends outside it.
  page.addEventListener("mouseup", onUp);
  options.glass.addEventListener("wheel", onWheel, { passive: false });
  options.glass.addEventListener("contextmenu", onContextMenu);
  const touchOptions = { passive: false } as const;
  options.glass.addEventListener("touchstart", onTouchStart, touchOptions);
  options.glass.addEventListener("touchmove", onTouchMove, touchOptions);
  options.glass.addEventListener("touchend", onTouchEnd, touchOptions);
  options.glass.addEventListener("touchcancel", onTouchCancel, touchOptions);
  const detach = () => {
    options.glass.removeEventListener("mousemove", onMove);
    options.glass.removeEventListener("mousedown", onDown);
    page.removeEventListener("mouseup", onUp);
    stopDragging();
    options.glass.removeEventListener("wheel", onWheel);
    keyboard.dispose();
    options.glass.removeEventListener("contextmenu", onContextMenu);
    options.glass.removeEventListener("touchstart", onTouchStart);
    options.glass.removeEventListener("touchmove", onTouchMove);
    options.glass.removeEventListener("touchend", onTouchEnd);
    options.glass.removeEventListener("touchcancel", onTouchCancel);
    touch = null;
    hand.stop();
    if (timer !== null) cancel(timer);
  };
  return { detach, keyboard, hand, wheel };
}

/** What a wheel or a finger over a picture goes to. */
interface Scrolled {
  hand: Pick<ReturnType<typeof createHandScroll<ModifierKeys>>, "down" | "move" | "up" | "stop">;
  wheel(event: WheelEvent, at: Place): void;
}
/** The last picture of a tab that is back does not scroll: the page is not known to be there still. */
const ONLY_SEEN: Scrolled = {
  hand: { down: () => false, move: () => false, up: () => false, stop() {} },
  wheel() {},
};

/** A finger that has moved less than this may still be a tap. */
const SLOP_PX = 10;

function passScrolls(
  doc: Document,
  page: Document,
  scrolls: (scroller: Element) => boolean,
  input: () => Scrolled | null,
): () => void {
  /** The place in the window that a point of the document is at. */
  const placeOf = ({ clientX, clientY }: Place): Place => {
    const { x, y, scale } = frameTransform(doc, page) ?? { x: 0, y: 0, scale: 1 };
    return { clientX: x + clientX * scale, clientY: y + clientY * scale };
  };
  const isTaken = (target: EventTarget | null, dx: number, dy: number) =>
    scrollCandidates(target, doc, dx, dy).some(
      (one) => one.target !== doc.defaultView && scrolls(one.target as Element),
    );
  const take = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onWheel = (event: WheelEvent) => {
    const picture = input();
    if (!event.isTrusted || picture === null) return;
    if (isTaken(event.target, event.deltaX, event.deltaY)) return;
    take(event);
    // The document has a clock of its own.
    picture.wheel(event, placeOf(event));
  };
  /** One finger, and whether it scrolls the picture. */
  let finger: { from: Place; pans: boolean } | null = null;
  const pointOf = (place: Place) => {
    const { clientX: x, clientY: y } = placeOf(place);
    return { x, y };
  };
  const onTouch = (event: TouchEvent) => {
    const picture = input();
    const touch = event.touches[0] ?? event.changedTouches[0];
    if (!event.isTrusted || picture === null || touch === undefined) return;
    if (event.type === "touchstart") {
      if (finger?.pans) picture.hand.stop();
      const { clientX, clientY } = touch;
      finger = event.touches.length === 1 ? { from: { clientX, clientY }, pans: false } : null;
      return;
    }
    if (finger === null) return;
    if (event.type === "touchmove") {
      const { from } = finger;
      const dx = from.clientX - touch.clientX;
      const dy = from.clientY - touch.clientY;
      if (!finger.pans && isTaken(event.target, dx, dy)) {
        finger = null;
        return;
      }
      // From the first: a browser that has begun to scroll cannot be told to stop.
      if (event.cancelable) event.preventDefault();
      if (!finger.pans && Math.hypot(dx, dy) <= SLOP_PX) return;
      if (!finger.pans) picture.hand.down(pointOf(from), event);
      finger.pans = true;
      event.stopImmediatePropagation();
      picture.hand.move(pointOf(touch), event);
      return;
    }
    if (finger.pans) {
      take(event);
      if (event.type === "touchend") picture.hand.up(pointOf(touch), event);
      else picture.hand.stop();
    }
    finger = null;
  };
  const listening = { capture: true, passive: false } as const;
  const touches = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
  doc.addEventListener("wheel", onWheel, listening);
  for (const type of touches) doc.addEventListener(type, onTouch, listening);
  return () => {
    doc.removeEventListener("wheel", onWheel, listening);
    for (const type of touches) doc.removeEventListener(type, onTouch, listening);
  };
}

function rawCanvasPoint(
  canvas: HTMLCanvasElement,
  event: Pick<MouseEvent, "clientX" | "clientY">,
): { vx: number; vy: number } {
  const rect = canvas.getBoundingClientRect();
  const size = logicalSize(canvas);
  return {
    vx: scalePoint(event.clientX - rect.left, rect.width, size.width),
    vy: scalePoint(event.clientY - rect.top, rect.height, size.height),
  };
}

function scalePoint(offset: number, rendered: number, intrinsic: number): number {
  if (!Number.isFinite(rendered) || rendered <= 0) return 0;
  return Math.max(0, Math.min(intrinsic - Number.EPSILON, (offset / rendered) * intrinsic));
}

function positiveDimension(value: number): number {
  return Math.max(1, Math.round(Number.isFinite(value) ? value : 1));
}
