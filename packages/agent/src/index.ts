/**
 * In-page agent entry point.
 *
 * Injected into EVERY attached target (top pages and OOPIFs) in the page's MAIN world via
 * Page.addScriptToEvaluateOnNewDocument.
 */
import {
  createRecordReadiness,
  createCommandHandler,
  type CrossOriginIframeMirror,
  type RecordReadinessController,
} from "./commands";
import {
  CMD_FN_NAME,
  EventType,
  MIRROR_NODE_FN_NAME,
  MIRROR_RECORD_CLASSES,
  SCRIPT_ANIMATIONS,
  type eventWithTime,
} from "@mirror/protocol";
import { createEmitter, type Emitter } from "./emit";
import { createMainWorldBridge } from "./main-world-bridge";
import { installClosedShadowShim } from "./shadow";
import { DEFAULT_AGENT_CONFIG, readAgentConfig, setHardened } from "./config";
import { installNativeMask } from "./native-mask";
import { captureUntainted } from "./untainted";
import { captureRtcConstructors, installCanvasRtcRecord } from "./canvas-rtc";
import { installVoiceBridge } from "./voice";
import { installNotificationShim } from "./notifications";
import { installVideoDrmMonitor } from "./video";
import { followDocument } from "./each-document";
import { captureClipboard, installClipboardHooks } from "./clipboard";
import { canStartCanvasSnapshotWorker } from "./canvas-snapshot";
import {
  captureCanvasSamplerNatives,
  matchesCanvasSite,
  startCanvasSampler,
  type CanvasSampler,
} from "./canvas-sampler";
import { record, setRecordHardening } from "@rrweb/record";
import { installFontCapture } from "./font-capture";
import { retainCheckoutIds, type ResettableIframeMirror } from "./frame-ids";
import { captureDocumentContext } from "./document-context";
import { followNaturalSizes } from "./natural-size";
import { followScriptAnimations } from "./script-animations";
import { startFocusReport } from "./focus-report";
import {
  acknowledgeAttachedDocument,
  broadcastStitchSync,
  createReturnedDocumentCheck,
  installStitchReadyListener,
  installStitchSyncForwarder,
  installStitchSyncListener,
  isCrossOriginChild,
  isHiddenBlankFrame,
  rrwebParentMessage,
  setStitchKey,
} from "./stitch";
import { markScrollEnd } from "./scroll-end";
import { followPageFonts } from "./page-fonts";
import { createPaintableWait } from "./paintable";
import { followPopovers } from "./popovers";
import { createInSightFirst } from "./in-sight";

/**
 * The session's config: a const of the closure createAgentBundle (build.mjs) puts around this
 * bundle, so no page global carries it. dist/agent.iife.js never runs without that closure.
 */
declare const __mirrorAgentConfig: unknown;
/** The standalone agent's guard against running twice in one document (legacy bridge only). */
const LEGACY_GUARD_NAME = "@mirror/agent/installed";
/** Voice is for Claude's own page only. */
const CLAUDE_HOSTNAME = "claude.ai";

/**
 * The pointer is the viewer's own, and the page's :hover shows under it at once. rrweb would record
 * its way in batches of 500 ms and replay it place by place: a second highlight that trails behind,
 * each step searching and restyling the whole page. Focus and blur are the page's, and stay.
 */
const UNRECORDED_POINTER = {
  mousemove: false,
  mouseInteraction: {
    MouseUp: false,
    MouseDown: false,
    Click: false,
    ContextMenu: false,
    DblClick: false,
    TouchStart: false,
    TouchEnd: false,
    TouchCancel: false,
  },
};

(() => {
  const w = window as unknown as Record<PropertyKey, unknown>;
  // Capture at the very start of agent initialization. The adapter uses these references for
  // every simple-peer setup even if page code later replaces the Window properties. Only the
  // standalone agent's in-page RTC (legacy bridge, below) uses them: with the gateway, media peers
  // live in its isolated world (isolated-rtc.ts).
  const rtcConstructors = captureRtcConstructors(globalThis);
  const clipboard = captureClipboard(navigator);
  const canvasNatives = captureCanvasSamplerNatives(globalThis);
  const config = readAgentConfig(
    typeof __mirrorAgentConfig === "undefined" ? undefined : __mirrorAgentConfig,
  );
  if (isHiddenBlankFrame()) return;
  // The checked-in default bundle remains usable by standalone agent fixtures. Production always
  // embeds fresh bridge names and never installs this named guard or the legacy command globals.
  const legacyBridge = config.bridge.bridgeKey === DEFAULT_AGENT_CONFIG.bridge.bridgeKey;
  if (legacyBridge) {
    const guard = Symbol.for(LEGACY_GUARD_NAME);
    if (w[guard] === true) return;
    w[guard] = true;
  }
  // Two worlds may both look for the listeners of one document, each for its own.
  const eachDocument = followDocument(window, `${config.bridge.inboundEventName}?`);
  const mainWorldBridge = legacyBridge
    ? undefined
    : createMainWorldBridge(config.bridge, eachDocument);
  const emitBinding = mainWorldBridge?.emitBinding;

  // Every replaced built-in, the agent's and rrweb's, looks like the browser's own (hardening).
  const mask = config.hardening ? installNativeMask(window) : undefined;
  setHardened(config.hardening);
  // rrweb's own wrappers go through the same mask (patches/@rrweb__record@2.1.1.patch), and it
  // reads the DOM through the browser's accessors taken here, before the shim below replaces any,
  // instead of borrowing them from a hidden iframe it would add to the page.
  if (mask !== undefined) {
    // Frames of this browser stitch and pass events up under its key, not under fixed names.
    setStitchKey(config.bridge.stitchKey);
    setRecordHardening({
      enabled: true,
      mask: mask.mask,
      untainted: captureUntainted(window),
      // Empty in the standalone bundle: rrweb then keeps its fixed `type: "rrweb"` messages.
      messageKey: config.bridge.stitchKey,
    });
  }

  // Must precede record() so rrweb's shadow observer and initial snapshot use the retained roots.
  installClosedShadowShim(mask);
  const whenPaintable = createPaintableWait(window);

  // What belongs to one document: made at the end for each that the window shows.
  let emitter: Emitter;
  let recordReadiness: RecordReadinessController;
  let isReturnedDocument: ReturnType<typeof createReturnedDocumentCheck>;
  let commandHandler: ReturnType<typeof createCommandHandler>;
  let sendInSightFirst: ReturnType<typeof createInSightFirst>;
  let focusReport: ReturnType<typeof startFocusReport> | null = null;
  let canvasSampler: CanvasSampler | null = null;

  const mirrorNode = (nodeId: number): Node | null => record.mirror.getNode(nodeId);
  const addFonts = followPageFonts({
    window,
    eachDocument,
    eventName: `${config.bridge.inboundEventName}!`,
    fonts: installFontCapture(window, mask === undefined ? {} : { mask }),
    nodeOf: mirrorNode,
    idOf: (node) => record.mirror.getId(node),
    tell: (event) => report(event),
  });
  const naturalSizes = followNaturalSizes(window, {
    nodeOf: mirrorNode,
    tell: (event) => report(event),
  });

  const popovers = followPopovers(window, (event) => report(event));

  /** Per-document epoch (D1): random uint32, and one more for each document that follows. */
  let nextDocId = crypto.getRandomValues(new Uint32Array(1))[0]!;
  const isTop = window === window.top;
  // A window that a page opened has that page's origin, and about:blank for its address at first.
  const site = window.origin === "null" ? location : new URL(window.origin);
  const onClaude = isTop && site.hostname === CLAUDE_HOSTNAME;
  installClipboardHooks({
    clipboard,
    eachDocument,
    emitter: { emitClipboard: (text) => emitter.emitClipboard(text) },
    ...(mask === undefined ? {} : { mask }),
  });
  // Only Claude's own page: its voice features are the purpose, and other sites keep their browser.
  const voice = onClaude
    ? installVoiceBridge(window, eachDocument, (message) => emitter.emitVoice(message), mask)
    : null;
  // Website notifications go to the person's device. Top documents only, and only with the
  // gateway's bridge: the standalone fixtures have nothing to answer them.
  const notifications =
    isTop && mainWorldBridge !== undefined && /^https?:$/.test(site.protocol)
      ? installNotificationShim(window, (message) => emitter.emitNotify(message), mask)
      : null;
  let crossOriginIframeMirror: CrossOriginIframeMirror | null = null;
  // Not in a frame of another site: it may be a challenge.
  const scriptAnimations = isTop
    ? followScriptAnimations(window, {
        mask,
        idOf: (node) => record.mirror.getId(node),
        nodeOf: mirrorNode,
        tell: (elements) => {
          if (recordReadiness.isStarted()) record.addCustomEvent(SCRIPT_ANIMATIONS, elements);
        },
      })
    : undefined;
  // Fixed for this window's life, and the same test rrweb makes once for passEmitsToParent: a
  // cross-origin child records itself and passes its events up; a same-origin child is recorded,
  // and its focus reported, by the document above it.
  const crossOriginChild = isCrossOriginChild();
  const canvasRtc = legacyBridge
    ? installCanvasRtcRecord({
        constructors: rtcConstructors,
        signalBindingName: config.bridge.rtcBindingName,
        exposeReceiver: true,
        onError: (error) => console.warn("mirror canvas WebRTC unavailable", error),
      })
    : null;
  const videoDrm = installVideoDrmMonitor({
    eachDocument,
    onBlocked: (id) => {
      if (canvasRtc) canvasRtc.notifyVideoBlocked(id);
      else mainWorldBridge?.notifyVideoBlocked(id);
    },
  });
  // Hardening: rrweb's canvas recording replaces every 2D and WebGL method, marks canvases with
  // __context and forces preserveDrawingBuffer; the sampler below reads pixels through natives
  // captured at start instead, on the sites listed for it.
  const recordCanvas = !config.hardening && config.canvas.enabled && canStartCanvasSnapshotWorker();
  /** Sends a change of this document that rrweb does not see, the way rrweb sends its own. */
  const report = (event: eventWithTime) => {
    if (!recordReadiness.isStarted()) return;
    if (isTop) emitter.emit({ kind: "rrweb", docId: emitter.docId, e: event });
    // The frames above translate its ids.
    else window.parent.postMessage(rrwebParentMessage(event, window.location.origin, false), "*");
  };

  /** Set while a snapshot is taken whose request the frames below already have. */
  let framesAsked = false;
  const command = (value: unknown) => commandHandler(value as Parameters<typeof commandHandler>[0]);
  if (legacyBridge) {
    w[CMD_FN_NAME] = command;
    w[MIRROR_NODE_FN_NAME] = mirrorNode;
  } else {
    mainWorldBridge!.install({
      command,
      node: mirrorNode,
      voice: (value) => voice?.receive(value),
      notify: (value) => notifications?.receive(value),
    });
  }

  function startRecording() {
    record({
      ...MIRROR_RECORD_CLASSES,
      recordCrossOriginIframes: true,
      recordCanvas,
      // Its own type only has rrweb's own times (patches/@rrweb__record@2.1.1.patch). A frame of
      // another site keeps `load`: it is small, and may be a challenge.
      ...(isTop && {
        recordAfter: whenPaintable as unknown as "load",
      }),
      sampling: {
        ...UNRECORDED_POINTER,
        ...(recordCanvas ? { canvas: config.canvas.fps } : {}),
      },
      ...(recordCanvas
        ? {
            dataURLOptions: { type: "image/webp", quality: config.canvas.quality },
          }
        : {}),
      // Hardening: rrweb's collectFonts replaces window.FontFace with a plain function; font-capture
      // already carries fonts added by script into the snapshot's CSS.
      collectFonts: !config.hardening,
      inlineStylesheet: true,
      inlineImages: false,
      maskAllInputs: false,
      maskInputOptions: { password: true },
      // No slimming: the snapshot keeps every node. rrweb 2.1.1 calls the option slimDOMOptions
      // (not slimDOM), and an empty object turns each of its rules off.
      slimDOMOptions: {},
      plugins: [
        ...(canvasRtc ? [canvasRtc.plugin] : []),
        videoDrm.plugin,
        {
          name: "@mirror/cross-origin-iframe-mirror",
          options: {},
          getMirror: (mirrors) => {
            crossOriginIframeMirror = retainCheckoutIds(
              mirrors.crossOriginIframeMirror as unknown as ResettableIframeMirror,
            );
          },
          eventProcessor: (event) => {
            naturalSizes.before(event);
            scriptAnimations?.(event);
            const framesFound = captureDocumentContext(
              event,
              mirrorNode,
              naturalSizes.record,
              popovers.isOpen,
            );
            popovers.settle();
            acknowledgeAttachedDocument(event, mirrorNode);
            markScrollEnd(event, mirrorNode);
            addFonts(event);
            // rrweb processes this initial snapshot in both top-level and cross-origin child
            // recorders. Waiting snapshot commands resume in a microtask, after rrweb finishes the
            // current startup call stack and flips its internal recording flag.
            if (event.type === EventType.FullSnapshot) {
              recordReadiness.markStarted();
              focusReport?.snapshotTaken();
              // A new snapshot here means new frames in the replay, so what is inside them has to
              // report after it. A request passed down before a delayed snapshot came too early.
              if (!isTop && !framesAsked) broadcastStitchSync();
              // Its canvases are blank in the replay until they are sent again.
              canvasSampler?.reset();
            }
            if (isReturnedDocument(event, framesFound)) broadcastStitchSync();
            return event;
          },
        },
      ],
      emit: (e) => {
        // D2: child recorders forward through rrweb's parent handshake. Their direct binding
        // streams carry hello diagnostics only; the top-level stream remains canonical.
        if (isTop) {
          sendInSightFirst(e);
          if (e.type === EventType.FullSnapshot) broadcastStitchSync();
        }
      },
    });
  }

  let started = false;
  let stopStitching: (() => void) | undefined;
  eachDocument((document, reopened) => {
    const docId = nextDocId;
    nextDocId = (docId + 1) >>> 0;
    const { emit, hold } = (emitter = createEmitter(docId, emitBinding, config.bridge.bindingName));
    recordReadiness = createRecordReadiness();
    isReturnedDocument = createReturnedDocumentCheck();
    commandHandler = createCommandHandler(emitter, {
      getCrossOriginIframeMirror: () => crossOriginIframeMirror,
      recordReadiness,
    });
    // One of the last document's that still waits for a frame goes out as that document's.
    sendInSightFirst = createInSightFirst({
      nodeOf: mirrorNode,
      idOf: (node) => record.mirror.getId(node),
      send: (e) => emit({ kind: "rrweb", docId, e }),
      hold,
    });

    // The window keeps its listeners for another document, ahead of the page's own.
    if (!started || reopened) {
      installStitchReadyListener(window);
      if (!isTop && !crossOriginChild) installStitchSyncForwarder(window);
    }
    stopStitching?.();
    if (crossOriginChild)
      stopStitching = installStitchSyncListener(window, {
        isRecorderStarted: recordReadiness.isStarted,
        onRecorderStarted: recordReadiness.onStarted,
        takeFullSnapshot: (asked) => {
          framesAsked = asked;
          try {
            record.takeFullSnapshot(true);
          } finally {
            framesAsked = false;
          }
        },
      });

    emit({ kind: "hello", docId, url: location.href, isTop, ts: Date.now() });
    notifications?.hello();

    focusReport?.dispose();
    canvasSampler?.stop();
    focusReport = canvasSampler = null;
    // A same-origin child is recorded, and its focus and canvases reported, by the one above it.
    if (isTop || crossOriginChild) {
      focusReport = startFocusReport({
        window,
        isTop,
        getId: (node) => record.mirror.getId(node),
        emit: (tag, focus) => {
          if (recordReadiness.isStarted()) record.addCustomEvent(tag, focus);
        },
      });
    }
    // As of any page: not before its stylesheets are there. One written anew may never be parsed.
    if (started && isTop && !reopened) whenPaintable(() => record.nextDocument());
    else if (started) record.nextDocument();
    else startRecording();
    started = true;
    if (
      !recordCanvas &&
      canvasNatives !== null &&
      (isTop || crossOriginChild) &&
      matchesCanvasSite(location, config.canvas.sites)
    ) {
      canvasSampler = startCanvasSampler({
        document,
        natives: canvasNatives,
        getId: (node) => record.mirror.getId(node),
        quality: config.canvas.quality,
        emit: report,
      });
    }
  });
})();
