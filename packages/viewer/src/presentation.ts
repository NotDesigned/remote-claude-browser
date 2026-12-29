import {
  encodeResumeCursors,
  viewportWithin,
  isInputUp,
  type Down,
  type InputUp,
  type PxQuality,
  type TabId,
  type SocketUp,
} from "@mirror/protocol";
import type { ViewMode } from "./client-session";
import { extractSnapshotViewport, type Mirror, type MirrorMessage } from "./mirror";
import { afterFrame } from "./mirror-parts";
import { createPxView, type PxView } from "./pxview";
import { createFieldHoles } from "./px-fields";
import { createBehind } from "./px-behind";
import { createUnder } from "./px-under";
import { videoOption } from "./px-video";
import type { GatewayAway, GatewayConnectionState } from "./ws";
import { deepActiveElement, isTextEditable } from "./input/keys";
import { followsFocusByItself } from "./input/focus-follow";

/** A size that still changes, as while a window is dragged, is not sent until it held this long. */
const RESIZE_SETTLE_MS = 100;
/**
 * A connection that is back within this long was never gone, for whoever looks at the page: it stays
 * as it is, and what is done with it meanwhile waits and goes out then (`hold`). Counted from when
 * the page is on screen: one that lost its connection while hidden has as long once it is shown.
 */
export const BRIEF_LOSS_MS = 2_000;
/** How often a driver asks again for a size the remote page drifted from. */
export const VIEWPORT_DRIFT_INTERVAL_MS = 2_000;

/**
 * Whether a measured size change must wait. Android WebViews (WeChat, QQ, UC, Samsung) shrink
 * the page for the soft keyboard. Reporting that as a new viewport made the stage inert while the
 * remote page re-laid out, which took focus from the field, closed the keyboard, grew the page
 * back and started over. A height-only change while a field here has focus is the keyboard; the
 * mirror just rescales, and the real size is reported once nobody is typing.
 */
export function defersViewport(
  current: { w: number; h: number; dpr: number } | undefined,
  measured: { w: number; h: number; dpr: number },
  editing: boolean,
): boolean {
  return (
    editing &&
    current !== undefined &&
    current.w === measured.w &&
    current.dpr === measured.dpr &&
    current.h !== measured.h
  );
}

/** A text field of the page, or pixel mode's keyboard textarea, has focus. */
function typingIn(host: HTMLElement): boolean {
  const active = deepActiveElement(host.ownerDocument);
  if (active === null || active === host.ownerDocument.body) return false;
  return (
    isTextEditable(active) && (host.contains(active) || active.ownerDocument !== host.ownerDocument)
  );
}
/** The first of them: page mode's own copy of a field. */
export function typingInPage(host: HTMLElement): boolean {
  return (
    typingIn(host) && deepActiveElement(host.ownerDocument)!.ownerDocument !== host.ownerDocument
  );
}

/**
 * On a phone, that is the soft keyboard being up for the mirror. A desktop has none, and its pixel
 * textarea keeps focus all the time.
 */
export function editingIn(host: HTMLElement): boolean {
  return !followsFocusByItself(host.ownerDocument.defaultView) && typingIn(host);
}

/**
 * A page waits this long at most for the first picture of its tab before it is put together behind it,
 * which takes this browser's time.
 */
const FIRST_PICTURE_MS = 4_000;

type Snapshot = Extract<Down, { t: "snapshot" }>;
type Viewport = Extract<SocketUp, { t: "view" }>;
/** The messages that say what is shown and whether it takes input. */
export type PresentationMessage =
  | MirrorMessage
  | Extract<Down, { t: "tabs" | "mode" | "px" | "vid" | "vid-cfg" | "view-ok" | "tab-state" }>
  | Extract<Down, { t: "px-areas" | "px-asked" | "px-scrolled" }>;
/** Part of the page's own stream, for page mode's replay of one tab. */
type DomUpdate = Extract<
  MirrorMessage,
  { t: "snapshot" | "delta" | "resync" | "caught-up" | "subtree" }
>;

interface PresentationOptions {
  host: HTMLElement;
  mirror: Mirror;
  send(message: SocketUp): void;
  entryTab: TabId | null;
  entryMode: ViewMode | null;
  preferredQuality(): PxQuality;
  /** Another tab is about to be shown: input to this one can still be sent. */
  onLeaveTab(): void;
  onTab(tab: TabId): void;
  onViewMode(mode: ViewMode): void;
  onTabMode(tab: TabId, mode: ViewMode): void;
  /** Whether the tab in view takes input: what waited for it can go now. */
  onInputReady(ready: boolean): void;
  /** What is done on the picture of the tab in view: `now`, or the page does not take it yet. */
  pictureInput(message: InputUp, now: boolean): void;
  /** A lost connection took longer than a moment to be back and usable: what waited for it is over. */
  onGone(): void;
  onPaint(): void;
  /** The page behind the picture was scrolled to where the page itself is at `top`, and stays there. */
  onPlaced(scroller: Element, top: number): void;
  /** It follows the page by itself again. */
  onReleased(): void;
  /** What of it scrolls got another width, and shows what it did before: nobody has scrolled it. */
  onFitted(scroller: Element): void;
  /** Whether typing goes on in the page's field that has focus, after a press on the picture there. */
  beforePress(point: { x: number; y: number }): boolean;
  /** Files that are pasted while the picture has the focus. */
  onPasteFiles(tab: TabId, files: File[]): void;
  /** Whether something typed in the page's fields is still on its way to it. */
  typing(): boolean;
  /** Takes note of what has been typed: what it returns says whether the page has that. */
  typed(): () => boolean;
  /** Other text fields of the page than before are seen through its picture. */
  onFields(): void;
  /** Calls back once nobody waits for this browser (`busy`). */
  calm(work: () => void): void;
}

/** One remote tab and one input agreement own the display, independent of the shell UI. */
export function createPresentation(options: PresentationOptions) {
  const { host, mirror, send } = options;
  const modes = new Map<TabId, ViewMode>();
  let { entryMode, entryTab } = options;
  let tab: TabId | null = null;
  let viewerId: string | null = null;
  /** As the gateway last said; a lost connection does not end it. */
  let driver = false;
  let connected = false;
  /** The page takes input now. */
  let ready = false;
  /** What was last said of that, to the stage and the shell. */
  let told = false;
  /** The connection was lost a moment ago, which nobody is told yet. */
  let brief: { timer?: ReturnType<typeof setTimeout> } | null = null;
  let reconnecting = false;
  let viewport: Viewport | undefined;
  /** The size each tab's page was last agreed at: it takes input at that size, shown or not. */
  const agreed = new Map<TabId, Viewport>();
  let viewportLimit: Extract<Down, { t: "hello" }>["viewportLimit"];
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Counts this viewer's clicks on tabs; from the clock, so that a reloaded page goes on counting. */
  let clicks = Date.now();
  /** The last of them, until a tab list answers it: a list from before must not take it back. */
  let clicked: number | undefined;
  let pixels: PxView | undefined;
  /** The mode asked for that has not been answered: another connection is asked for it again. */
  let asked: ViewMode | null = null;
  /** The first picture of the tab in view has not come: what has of the page itself, if a whole one. */
  let held: { updates: DomUpdate[]; timer: ReturnType<typeof setTimeout> } | undefined;
  host.inert = true;
  options.onInputReady(false);

  const modeFor = (target: TabId): ViewMode => modes.get(target) ?? "dom";
  /**
   * Where input to a tab goes: to the page; to the page, once the connection is back and the size
   * agreed; or nowhere, as another tab or mode is in view, or another viewer drives. The page itself
   * takes input behind its picture too, through holes in that (px-fields.ts).
   */
  const inputGoes = (target: TabId, mode: ViewMode): "now" | "later" | "nowhere" =>
    !driver || tab !== target || (mode === "px" && modeFor(target) !== "px")
      ? "nowhere"
      : ready
        ? "now"
        : "later";
  const canInput = (target: TabId, mode: ViewMode) => inputGoes(target, mode) === "now";

  const inputReady = (value: boolean) => {
    if (value && viewport !== undefined) agreed.set(viewport.tab, viewport);
    ready = value;
    if (value) endBrief();
    tell();
  };
  const tell = () => {
    // Said again when it takes input still, or again: something may have waited for that.
    if (brief !== null || (!ready && !told)) return;
    told = ready;
    // Making the stage inert takes focus from its field, which closes a phone's keyboard and ends
    // an IME's composition: whoever types in a field of the page goes on, and it waits.
    const dom = tab !== null && modeFor(tab) === "dom";
    host.inert = !ready && !(dom ? typingIn(host) : editingIn(host) || typingInPage(host));
    options.onInputReady(ready);
  };
  const countBrief = () => {
    if (brief === null || brief.timer !== undefined || host.ownerDocument.hidden) return;
    brief.timer = setTimeout(() => {
      endBrief();
      tell();
      options.onGone();
    }, BRIEF_LOSS_MS);
  };
  const endBrief = () => {
    clearTimeout(brief?.timer);
    brief = null;
  };

  const measureViewport = () => {
    const { clientWidth: w, clientHeight: h } = host;
    const dpr = host.ownerDocument.defaultView?.devicePixelRatio || 1;
    return viewportWithin({ w, h, dpr }, viewportLimit);
  };
  const matchesHost = (size: Viewport | undefined, { w, h, dpr } = measureViewport()) =>
    size !== undefined && size.tab === tab && size.w === w && size.h === h && size.dpr === dpr;
  /** The page keeps this size while a phone's keyboard covers part of it. */
  const covered = (size: Viewport | undefined, measured = measureViewport()) =>
    size?.tab === tab && defersViewport(size, measured, editingIn(host));

  /**
   * `certain`: the height is not that of a keyboard, which will be gone again.
   * `laidOut`: the page in view has the size already, and goes on taking input.
   */
  const reportViewport = ({ certain = false, laidOut = false } = {}) => {
    resizeTimer = undefined;
    if (!connected || !driver || tab === null) return;
    const measured = measureViewport();
    if (measured.w <= 0 || measured.h <= 0 || matchesHost(viewport, measured)) return;
    if (!certain && covered(viewport, measured)) {
      // Look again later: the keyboard closes, or the person leaves the field.
      scheduleViewport(1_000);
      return;
    }
    if (!laidOut && !matchesHost(agreed.get(tab), measured)) inputReady(false);
    viewport = { t: "view", tab, ...measured };
    send(viewport);
  };
  const scheduleViewport = (delay = 0) => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => reportViewport(), delay);
  };

  const takeHeld = (): DomUpdate[] => {
    const updates = held?.updates ?? [];
    clearTimeout(held?.timer);
    held = undefined;
    return updates;
  };
  const releaseHeld = () => {
    for (const message of takeHeld()) if (message.tab === tab) mirror.handle(message);
  };
  const awaitPicture = () => {
    takeHeld();
    held = { updates: [], timer: setTimeout(releaseHeld, FIRST_PICTURE_MS) };
  };
  if (entryMode === "px") awaitPicture();

  const follow = (next: TabId) => {
    if (tab === next) return;
    if (tab !== null) {
      options.onLeaveTab();
      if (modeFor(next) === "px") awaitPicture();
      else takeHeld();
    }
    behind.leave();
    fields.told([]);
    // A scroll that ends with it still has a word for the page that is left.
    pixels?.selectTab(next);
    tab = next;
    viewport = undefined;
    options.onTab(next);
    if (mirror.getActiveTab() !== null) mirror.selectTab(next);
    mirror.pictured(modeFor(next) === "px");
    // Its last picture is seen first.
    if (modeFor(next) === "px") liesSoon();
    else behind.lift();
    // A page this viewer kept takes input as soon as it is shown again.
    inputReady(
      connected && driver && mirror.resumeCursor()?.tab === next && matchesHost(agreed.get(next)),
    );
    scheduleViewport();
  };

  const activate = (target: TabId) => {
    clicked = ++clicks;
    follow(target);
    send({ t: "nav", tab: target, action: "activate", number: clicked });
  };

  const sendMode = (target: TabId, mode: ViewMode, quality: PxQuality) => {
    asked = mode;
    if (mode === "px") send({ t: "mode", tab: target, mode, quality, ...videoOption() });
    else send({ t: "mode", tab: target, mode });
  };

  /** Page mode's copy of the page in view. That of the tab before stays in its place for a while. */
  const frame = () =>
    tab !== null && mirror.getEpoch(tab) !== undefined ? mirror.getIframe() : null;
  const copy = () => frame()?.contentDocument ?? null;
  const fields = createFieldHoles({
    frame,
    canvas: () => pixels?.getCanvas() ?? null,
    cut: (holes) => pixels?.cut(holes),
    typing: options.typing,
    typed: options.typed,
    calm: options.calm,
    onChange: options.onFields,
    onMoved: () => mirror.wake(),
  });
  const behind = createBehind({
    copy,
    moved(scroller) {
      options.onFitted(scroller);
      fields.update();
    },
    calm: options.calm,
  });
  const busy = () => pixels?.busy() === true;
  /** It lies there, as the page in view said last what it has where. */
  const lies = () => {
    if (busy()) return liesSoon();
    const said = tab === null ? undefined : pixels?.said(tab);
    behind.lay(said?.areas ?? []);
    fields.told(driver ? (said?.fields ?? []) : [], said?.areas);
    pixels?.copied();
  };
  let toLie = false;
  const liesSoon = () => {
    if (toLie) return;
    toLie = true;
    options.calm(() => {
      toLie = false;
      if (tab !== null && modeFor(tab) === "px") lies();
    });
  };
  const under = {
    document: copy,
    width: () => frame()?.clientWidth ?? 0,
    placed: options.onPlaced,
    released: options.onReleased,
  };
  const ensurePixels = () => {
    if (pixels) return pixels;
    pixels = createPxView({
      container: host,
      send(message) {
        if (!("tab" in message) || message.tab !== tab) return;
        const goes = inputGoes(tab, "px");
        if (goes === "nowhere") return;
        if (isInputUp(message)) options.pictureInput(message, goes === "now");
        // The decoder's recovery needs no agreement on a size.
        else if (goes === "now" || message.t === "vid-key" || message.t === "mode") send(message);
      },
      canInput: () => driver && ready,
      under: (x, y, area) => createUnder(under, x, y, area),
      ahead: fields.scrolling,
      calm: options.calm,
      beforePress: options.beforePress,
      onPasteFiles: options.onPasteFiles,
      onPaint() {
        options.onPaint();
        fields.painted();
        // Once it is on the screen.
        if (held) afterFrame(host.ownerDocument.defaultView!, releaseHeld);
      },
    });
    if (tab !== null) pixels.selectTab(tab);
    return pixels;
  };

  const matchesViewport = (target: TabId, w: number, h: number) =>
    driver && tab === target && viewport?.tab === target && viewport.w === w && viewport.h === h;

  /**
   * The page in view is no longer the size this driver agreed (something in the remote browser
   * resized it). Ask for the size again: the gateway applies it once more when the page differs.
   * Without this the page stayed at the wrong size, cut off or with a gap, until the viewer's own
   * size changed. Spaced out, in case the page keeps changing size by itself.
   */
  let lastDriftAt = -Infinity;
  const viewportDrifted = (target: TabId, size: { w: number; h: number }) => {
    if (!driver || !ready || tab !== target || viewport?.tab !== target) return;
    // The window is another size for a moment as its picture begins and ends.
    if (modeFor(target) === "px") return;
    if (viewport.w === size.w && viewport.h === size.h) return;
    const wait = Math.max(0, lastDriftAt + VIEWPORT_DRIFT_INTERVAL_MS - Date.now());
    lastDriftAt = Date.now() + wait;
    viewport = undefined;
    agreed.delete(target);
    scheduleViewport(wait);
  };

  const snapshotApplied = (snapshot: Snapshot) => {
    if (!driver || snapshot.tab !== tab) return;
    if (snapshot.reason === "viewport") {
      const size = extractSnapshotViewport(snapshot);
      if (!size || !matchesViewport(snapshot.tab, size.w, size.h)) return;
      send({ t: "view-ack", tab: snapshot.tab, epoch: snapshot.epoch });
      inputReady(true);
    } else if (!ready) scheduleViewport();
    else {
      const size = extractSnapshotViewport(snapshot);
      if (size) viewportDrifted(snapshot.tab, size);
    }
  };

  const domUpdate = (message: DomUpdate) => {
    // Select provisionally when the join snapshot arrives before the tab list.
    if (tab === null && message.t === "snapshot") follow(message.tab);
    if (tab !== null && message.tab !== tab) return;
    // A picture takes input whether the page behind it is put together or not, and the page may have
    // taken its size while the first one is on its way.
    if (
      message.t === "snapshot" &&
      (modeFor(message.tab) === "px" || (held && message.reason === "viewport"))
    )
      snapshotApplied(message);
    if (held && (held.updates.length > 0 || message.t === "snapshot")) held.updates.push(message);
    else mirror.handle(message);
  };

  return {
    canInput,
    inputGoes,
    /** The connection is gone, but nobody has been told yet. */
    brieflyLost: () => brief !== null,
    /** The page came on screen: a connection lost before that has been gone for a moment only. */
    seen: countBrief,
    isDriver: () => driver,
    activeTab: () => tab,
    snapshotApplied(snapshot: Snapshot) {
      if (modeFor(snapshot.tab) === "dom") snapshotApplied(snapshot);
      else lies();
    },
    /** The page has its stylesheets now: what of it is where may be other than it was. */
    styled() {
      if (tab !== null && modeFor(tab) === "px") lies();
    },
    /** Whether a hand is on the picture, which nothing else is to hold up. */
    busy,
    /** Whether the next connection is to bring the picture before the page. */
    pictureFirst: () => (tab === null ? entryMode : modeFor(tab)) === "px",
    /** The page has changed here, or what is typed in it. */
    changed() {
      fields.update();
      behind.update();
    },
    copy,
    /** The page's text fields that are seen through its picture. */
    fields,
    /** Whether a tab's page is seen: all of it, or its text fields, through its picture. */
    pictured: (target: TabId) => modeFor(target) === "px",
    keyboard: () => pixels?.keyboard() ?? null,
    passScrolls: (doc: Document) => ensurePixels().passScrolls(doc, fields.scrolls),
    remoteViewport: viewportDrifted,
    activate,
    requestMode(mode: ViewMode, quality: PxQuality) {
      if (tab === null) entryMode = mode;
      else sendMode(tab, mode, quality);
      options.onViewMode(mode);
    },
    /** The page is on screen again on the connection it kept: a size not agreed is asked for again. */
    shown() {
      if (!ready) viewport = undefined;
      scheduleViewport();
    },
    updateQuality(quality: PxQuality) {
      if (tab !== null && modeFor(tab) === "px") sendMode(tab, "px", quality);
    },
    /** The box has another height at once and for good, not on the way to one as in `resized`. */
    barsMoved() {
      const { w, h } = measureViewport();
      // One replayed as it is, and not a larger page fitted to the box.
      const laidOut =
        tab !== null &&
        modeFor(tab) === "dom" &&
        canInput(tab, "dom") &&
        w === host.clientWidth &&
        h === host.clientHeight;
      if (laidOut) mirror.resizeAhead(w, h);
      mirror.refreshViewportLayout();
      clearTimeout(resizeTimer);
      reportViewport({ certain: true, laidOut });
    },
    resized() {
      mirror.refreshViewportLayout();
      pixels?.resized();
      fields.update();
      scheduleViewport(RESIZE_SETTLE_MS);
    },
    resumeParam() {
      const cursor = mirror.resumeCursor();
      return tab !== null && cursor?.tab === tab ? encodeResumeCursors([cursor]) : null;
    },
    connectionChanged(state: GatewayConnectionState, reconnected: boolean, away?: GatewayAway) {
      if (state === "open") {
        reconnecting = reconnected;
        return;
      }
      const lostNow = connected;
      connected = false;
      if (state === "replaced" || state === "ended") {
        // Another page has the session, or it is over: nothing done here goes anywhere.
        driver = false;
        endBrief();
      } else if (away === "asleep") {
        // The page in view is closed: nothing done to it goes anywhere, and another one takes long.
        endBrief();
      } else if (lostNow && brief === null) {
        brief = {};
        countBrief();
      }
      inputReady(false);
      clearTimeout(resizeTimer);
      if (state !== "closed") return;
      if (held) held.updates = [];
      if (tab !== null) entryMode ??= asked ?? modes.get(tab) ?? null;
      asked = null;
      mirror.connectionLost();
    },
    handle(message: PresentationMessage) {
      switch (message.t) {
        case "snapshot":
        case "delta":
        case "resync":
        case "caught-up":
        case "subtree":
          domUpdate(message);
          break;
        case "hello": {
          mirror.handle(message);
          viewportLimit = message.viewportLimit;
          const resumed = reconnecting && tab !== null && message.resumed?.includes(tab) === true;
          if (reconnecting) mirror.connectionRestored(resumed);
          reconnecting = false;
          connected = true;
          viewerId = message.viewerId;
          driver = message.role === "driver";
          // What the last connection was asked for, this one does not answer: it is asked again.
          if (clicked !== undefined && tab !== null && driver) activate(tab);
          else clicked = undefined;
          if (!resumed || !driver) viewport = undefined;
          agreed.clear();
          inputReady(resumed && driver && (matchesHost(viewport) || covered(viewport)));
          scheduleViewport();
          break;
        }
        case "driver": {
          mirror.handle(message);
          const changed = viewerId !== null && viewerId === message.viewerId;
          if (changed === driver) break;
          driver = changed;
          if (tab !== null && modeFor(tab) === "px") lies();
          viewport = undefined;
          agreed.clear();
          inputReady(false);
          if (driver) scheduleViewport();
          break;
        }
        case "tabs": {
          mirror.keepTabs(message.tabs.map(({ id }) => id));
          // The page kept of a tab put to sleep is still shown at once, but there is none behind it.
          for (const { id, asleep } of message.tabs) if (asleep) agreed.delete(id);
          const active = message.tabs.find((candidate) => candidate.active);
          if (!active) break;
          // A gateway that does not number them (from before this build) is taken at its word.
          if (clicked !== undefined && (message.answered ?? clicked) !== clicked) break;
          clicked = undefined;
          const requestedTab = message.tabs.find(({ id }) => id === entryTab)?.id ?? active.id;
          const requestedMode = entryMode;
          entryTab = null;
          entryMode = null;
          follow(active.id);
          if (requestedMode !== null) {
            if (requestedTab !== active.id) activate(requestedTab);
            sendMode(requestedTab, requestedMode, options.preferredQuality());
          }
          break;
        }
        case "mode":
          if (message.tab === tab) asked = null;
          modes.set(message.tab, message.mode);
          if (message.mode === "px") ensurePixels().handle(message);
          else pixels?.handle(message);
          options.onTabMode(message.tab, message.mode);
          if (message.tab === tab) {
            // What is put together behind the picture is there with its end.
            mirror.pictured(message.mode === "px");
            if (message.mode === "px") lies();
            else {
              behind.lift();
              fields.told([]);
            }
            // Not told of the one it opens in, but refused it.
            if (message.mode === "dom" && entryMode !== "px") releaseHeld();
            options.onViewMode(message.mode);
            if (message.mode === "dom") scheduleViewport();
          }
          break;
        case "px":
          send({ t: "px-ack", tab: message.tab });
          // Both frame formats share display ownership inside PxView.
          ensurePixels().handle(message);
          break;
        case "vid":
          send({ t: "px-ack", tab: message.tab, seq: message.seq });
          ensurePixels().handle(message);
          break;
        case "vid-cfg":
          ensurePixels().handle(message);
          break;
        case "px-areas":
          pixels?.handle(message);
          if (message.tab === tab) lies();
          break;
        case "px-asked":
        case "px-scrolled":
          pixels?.handle(message);
          break;
        case "view-ok":
          if (matchesViewport(message.tab, message.w, message.h)) inputReady(true);
          break;
        case "tab-state":
          agreed.delete(message.tab);
          if (message.tab === tab) {
            inputReady(false);
            if (message.state === "ready") {
              viewport = undefined;
              scheduleViewport();
            }
          }
          break;
        case "rtc-sig":
        case "pong":
          mirror.handle(message);
          break;
        default:
          message satisfies never;
      }
    },
    dispose() {
      connected = driver = false;
      endBrief();
      inputReady(false);
      clearTimeout(resizeTimer);
      takeHeld();
      fields.dispose();
      behind.lift();
      pixels?.destroy();
      mirror.teardown();
    },
  };
}
