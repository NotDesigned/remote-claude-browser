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
} from "./commands";
import {
  CMD_FN_NAME,
  EventType,
  MIRROR_NODE_FN_NAME,
  MIRROR_RECORD_CLASSES,
} from "@mirror/protocol";
import { createEmitter, type BindingFn, type RuntimeBindingHandle } from "./emit";
import { installClosedShadowShim } from "./shadow";
import {
  DEFAULT_AGENT_CONFIG,
  readAgentConfig,
  setHardened,
  type AgentBridgeConfig,
} from "./config";
import { installNativeMask } from "./native-mask";
import { captureUntainted } from "./untainted";
import { captureRtcConstructors, installCanvasRtcRecord } from "./canvas-rtc";
import { installVoiceBridge } from "./voice";
import { installNotificationShim } from "./notifications";
import { installVideoDrmMonitor } from "./video";
import { captureClipboard, installClipboardHooks } from "./clipboard";
import { canStartCanvasSnapshotWorker } from "./canvas-snapshot";
import {
  captureCanvasSamplerNatives,
  matchesCanvasSite,
  startCanvasSampler,
  type CanvasSampler,
} from "./canvas-sampler";
import { record, setRecordHardening } from "@rrweb/record";
import { addFontsToSnapshot, installFontCapture } from "./font-capture";
import { retainCheckoutIds, type ResettableIframeMirror } from "./frame-ids";
import { captureDocumentContext } from "./document-context";
import { startWorkingMarkCapture } from "./working-mark";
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

/**
 * The session's config: a const of the closure createAgentBundle (build.mjs) puts around this
 * bundle, so no page global carries it. dist/agent.iife.js never runs without that closure.
 */
declare const __mirrorAgentConfig: unknown;
/** The standalone agent's guard against running twice in one document (legacy bridge only). */
const LEGACY_GUARD_NAME = "@mirror/agent/installed";
const VOICE_HOSTNAME = "claude.ai";

interface MainWorldBridge {
  emitBinding: RuntimeBindingHandle;
  notifyVideoBlocked(id?: number): void;
  install(handlers: {
    command(value: unknown): void;
    node(nodeId: number): Node | null;
    voice(value: unknown): void;
    notify(value: unknown): void;
  }): void;
}

function createMainWorldBridge(config: AgentBridgeConfig): MainWorldBridge {
  const nativeAddEventListener = EventTarget.prototype.addEventListener;
  const nativeDispatchEvent = EventTarget.prototype.dispatchEvent;
  const NativeCustomEvent = CustomEvent;
  const nativeCustomEventDetail = Object.getOwnPropertyDescriptor(
    CustomEvent.prototype,
    "detail",
  )?.get;
  const apply = Reflect.apply;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  let ready = false;

  nativeAddEventListener.call(document, config.readyEventName, () => {
    ready = true;
  });

  // `lane` newline `payload`, read by the isolated bridge (gateway browser/bridge.ts). A payload is
  // already a JSON chunk of up to 256K characters: wrapping it in another JSON envelope cost a
  // stringify and a parse of all of it, with every quote escaped, for each chunk.
  const eventBinding =
    (lane: "agent" | "rtc-blocked"): BindingFn =>
    (payload) => {
      nativeDispatchEvent.call(
        document,
        new NativeCustomEvent(config.outboundEventName, { detail: `${lane}\n${payload}` }),
      );
    };
  const emit = eventBinding("agent");
  const blocked = eventBinding("rtc-blocked");
  const bindingHandle = (binding: BindingFn): RuntimeBindingHandle => ({
    get: () => (ready ? binding : undefined),
  });

  return {
    emitBinding: bindingHandle(emit),
    notifyVideoBlocked: (id) => blocked(stringify({ id })),
    install(handlers) {
      nativeAddEventListener.call(document, config.inboundEventName, (event) => {
        const detail =
          nativeCustomEventDetail !== undefined
            ? apply(nativeCustomEventDetail, event, [])
            : (event as CustomEvent<unknown>).detail;
        if (typeof detail !== "string") return;
        let envelope: unknown;
        try {
          envelope = parse(detail);
        } catch {
          return;
        }
        if (typeof envelope !== "object" || envelope === null) return;
        const method = (envelope as { method?: unknown }).method;
        const args = (envelope as { args?: unknown }).args;
        if (!Array.isArray(args)) return;
        if (method === "command") {
          handlers.command(args[0]);
          return;
        }
        if (method === "voice") {
          handlers.voice(args[0]);
          return;
        }
        if (method === "notify") {
          handlers.notify(args[0]);
          return;
        }
        if (method !== "node" || typeof args[0] !== "number") return;
        const node = handlers.node(args[0]);
        if (node === null) return;
        nativeDispatchEvent.call(node, new NativeCustomEvent(config.nodeResponseEventName));
      });
    },
  };
}

(() => {
  const w = window as unknown as Record<PropertyKey, unknown>;
  // Capture at the very start of agent initialization. The adapter uses these references for
  // every simple-peer setup even if page code later replaces the Window properties.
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
  const mainWorldBridge = legacyBridge ? undefined : createMainWorldBridge(config.bridge);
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
      ...(config.bridge.stitchKey === "" ? {} : { messageKey: config.bridge.stitchKey }),
    });
  }

  // Must precede record() so rrweb's shadow observer and initial snapshot use the retained roots.
  installClosedShadowShim(mask);
  // A cross-origin child's snapshot is the only way its fonts reach the replay.
  const isReturnedDocument = createReturnedDocumentCheck();
  const fontCapture = installFontCapture(window, {
    ...(mask === undefined ? {} : { mask }),
    onLateFont: () => {
      if (!isCrossOriginChild() || !recordReadiness.isStarted()) return;
      // That replaces the nodes of the frames below, which have to report again: the snapshot's
      // own processing (below) asks them, once.
      record.takeFullSnapshot(true);
    },
  });

  // Per-document epoch (D1): random uint32, minted once per document.
  const docId = crypto.getRandomValues(new Uint32Array(1))[0]!;
  const isTop = window === window.top;
  const emitter = createEmitter(docId, emitBinding, config.bridge.bindingName);
  installClipboardHooks({
    clipboard,
    emitter,
    ...(mask === undefined ? {} : { mask }),
  });
  // Only Claude's own page: its voice features are the purpose, and other sites keep their browser.
  const voice =
    isTop && location.hostname === VOICE_HOSTNAME
      ? installVoiceBridge(window, (message) => emitter.emitVoice(message), mask)
      : null;
  // Website notifications go to the person's device. Top documents only, and only with the
  // gateway's bridge: the standalone fixtures have nothing to answer them.
  const notifications =
    isTop && mainWorldBridge !== undefined && /^https?:$/.test(location.protocol)
      ? installNotificationShim(window, (message) => emitter.emitNotify(message), mask)
      : null;
  let crossOriginIframeMirror: CrossOriginIframeMirror | null = null;
  const recordReadiness = createRecordReadiness();
  const resetWorkingMark =
    isTop && location.hostname === "claude.ai"
      ? startWorkingMarkCapture(
          (node) => record.mirror.getId(node),
          (tag, payload) => {
            if (recordReadiness.isStarted()) record.addCustomEvent(tag, payload);
          },
        )
      : undefined;
  // A same-origin child is recorded, and its focus reported, by the document above it.
  const focusReport =
    isTop || isCrossOriginChild()
      ? startFocusReport({
          window,
          isTop,
          getId: (node) => record.mirror.getId(node),
          emit: (tag, focus) => {
            if (recordReadiness.isStarted()) record.addCustomEvent(tag, focus);
          },
        })
      : null;
  const canvasRtc = legacyBridge
    ? installCanvasRtcRecord({
        constructors: rtcConstructors,
        signalBindingName: config.bridge.rtcBindingName,
        exposeReceiver: true,
        onError: (error) => console.warn("mirror canvas WebRTC unavailable", error),
      })
    : null;
  const videoDrm = installVideoDrmMonitor({
    onBlocked: (id) => {
      if (canvasRtc) canvasRtc.notifyVideoBlocked(id);
      else mainWorldBridge?.notifyVideoBlocked(id);
    },
  });
  // Hardening: rrweb's canvas recording replaces every 2D and WebGL method, marks canvases with
  // __context and forces preserveDrawingBuffer; the sampler below reads pixels through natives
  // captured at start instead, on the sites listed for it.
  const recordCanvas = !config.hardening && config.canvas.enabled && canStartCanvasSnapshotWorker();
  let canvasSampler: CanvasSampler | null = null;

  installStitchReadyListener(window);
  /** Set while a snapshot is taken whose request the frames below already have. */
  let framesAsked = false;
  if (isCrossOriginChild()) {
    installStitchSyncListener(window, {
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
  } else if (window !== window.top) {
    installStitchSyncForwarder(window);
  }

  const commandHandler = createCommandHandler(emitter, {
    getCrossOriginIframeMirror: () => crossOriginIframeMirror,
    recordReadiness,
  });
  const mirrorNode = (nodeId: number): Node | null => record.mirror.getNode(nodeId);
  if (legacyBridge) {
    w[CMD_FN_NAME] = commandHandler;
    w[MIRROR_NODE_FN_NAME] = mirrorNode;
  } else {
    mainWorldBridge!.install({
      command(value) {
        commandHandler(value as Parameters<typeof commandHandler>[0]);
      },
      node: mirrorNode,
      voice: (value) => voice?.receive(value),
      notify: (value) => notifications?.receive(value),
    });
  }

  emitter.emit({ kind: "hello", docId, url: location.href, isTop, ts: Date.now() });

  function startRecording() {
    record({
      ...MIRROR_RECORD_CLASSES,
      recordCrossOriginIframes: true,
      recordCanvas,
      ...(recordCanvas
        ? {
            sampling: { canvas: config.canvas.fps },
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
      // rrweb 2.1.1 calls this option slimDOMOptions; an empty object explicitly disables every
      // slimming rule and is the pinned-version equivalent of the plan's `slimDOM: false`.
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
            const framesFound = captureDocumentContext(event, mirrorNode);
            acknowledgeAttachedDocument(event, mirrorNode);
            // rrweb processes this initial snapshot in both top-level and cross-origin child
            // recorders. Waiting snapshot commands resume in a microtask, after rrweb finishes the
            // current startup call stack and flips its internal recording flag.
            if (event.type === EventType.FullSnapshot) {
              addFontsToSnapshot(event.data.node, fontCapture.css());
              recordReadiness.markStarted();
              resetWorkingMark?.();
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
          emitter.emit({ kind: "rrweb", docId, e });
          if (e.type === EventType.FullSnapshot) broadcastStitchSync();
        }
      },
    });
  }
  startRecording();

  // A same-origin child is recorded by the document above it, which samples its canvases too.
  if (
    !recordCanvas &&
    canvasNatives !== null &&
    (isTop || isCrossOriginChild()) &&
    matchesCanvasSite(location, config.canvas.sites)
  ) {
    canvasSampler = startCanvasSampler({
      document,
      natives: canvasNatives,
      getId: (node) => record.mirror.getId(node),
      quality: config.canvas.quality,
      emit: (event) => {
        if (!recordReadiness.isStarted()) return;
        if (isTop) emitter.emit({ kind: "rrweb", docId, e: event });
        // The way rrweb itself passes a child's events up, so the frames above translate its ids.
        else
          window.parent.postMessage(rrwebParentMessage(event, window.location.origin, false), "*");
      },
    });
  }
})();
