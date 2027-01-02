/**
 * Claude's microphone and sound, on a browser that has neither.
 *
 * The real browser runs on a server, so the page's microphone is fed from the viewer's device and
 * what the page plays is sent back to it. Doing this inside the page keeps every client's audio on
 * its own connection, where a shared system sound device would mix them together. Whole-tab capture
 * was the alternative, but Chromium shows a sharing bar with it, which changes the page's height.
 */
import {
  VOICE_SAMPLE_RATE,
  createVoiceQueue,
  decodeVoiceSamples,
  encodeVoiceSamples,
} from "@mirror/protocol";
import {
  apply,
  setAdd,
  setDelete,
  setForEach,
  setHas,
  weakMapGet,
  weakMapHas,
  weakMapSet,
  weakSetAdd,
  weakSetHas,
} from "./captured";
import type { EachDocument } from "./each-document";
import { replaceAccessor, replaceMethod, type NativeMask } from "./native-mask";

/** About 85 ms at the voice rate: a low enough message rate for the binding. */
const FRAME_SAMPLES = 2048;
/**
 * So many pieces are asked for at once. A page that only draws gives anything else a turn once a frame, and one
 * question gets one piece: with four frames a second, as of Claude's voice mode without a graphics card, 10 ms of
 * sound came every quarter of a second, and the rest was lost.
 */
const ASKED_AT_ONCE = 100;
/** So many pieces of the sound, 10 ms each, wait for a page that is busy; a longer moment loses the oldest. */
const MOST_WAITING = 500;
const SILENT_PEAK = 0.0005;
/** Keeps sending this many silent frames, so the end of a sound is not cut off. */
const SILENT_FRAMES_KEPT = 4;
/** What an element plays, or how loud, is another one after these. */
const ELEMENT_CHANGES = ["play", "pause", "emptied", "loadedmetadata", "volumechange"];
const MIC_ANSWER_TIMEOUT_MS = 60_000;
/** Scheduling ahead of the clock absorbs uneven arrival. */
const MIC_LEAD_S = 0.06;
const MIC_MAX_LAG_S = 1;

export type VoiceOut =
  | {
      audio: string;
      /**
       * Which kinds of source were heard in this frame, sent when it is the first time that these
       * were heard together. More than one means that the page plays, or this hears, a sound twice.
       */
      from?: string;
    }
  | { mic: boolean };

/** What this uses of Chromium's MediaStreamTrackProcessor, which TypeScript's DOM does not have. */
type TrackReader = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<AudioData>;
};

/** One way sound reaches the mixer. */
interface Tap {
  kind: "context" | "element";
  gain: GainNode;
  meter: AnalyserNode;
}

export interface VoiceBridge {
  receive(value: unknown): void;
}

export function installVoiceBridge(
  target: Window & typeof globalThis,
  eachDocument: EachDocument,
  send: (message: VoiceOut) => void,
  /** Hardening: the replaced Web Audio and media methods look like the browser's own. */
  mask?: NativeMask,
): VoiceBridge {
  const masked = <T extends object>(name: string, fake: T, original: object): T =>
    replaceMethod(name, fake, original, mask);
  const NativeAudioContext = target.AudioContext;
  const NativeOffline = target.OfflineAudioContext;
  const NativeDestination = target.AudioDestinationNode;
  const NativeMediaStream = target.MediaStream;
  const nativeConnect = target.AudioNode.prototype.connect as (
    this: AudioNode,
    destination: AudioNode,
  ) => AudioNode;
  const nativeDisconnect = target.AudioNode.prototype.disconnect as (
    this: AudioNode,
    destination?: AudioNode,
  ) => void;
  const NativeElementSource = target.MediaElementAudioSourceNode;
  const NativeTrackReader = (target as unknown as { MediaStreamTrackProcessor: TrackReader })
    .MediaStreamTrackProcessor;
  const nativeDispatchEvent = target.EventTarget.prototype.dispatchEvent;
  const NativeEvent = target.Event;
  const connectNode = (node: AudioNode, destination: AudioNode): void => {
    apply(nativeConnect, node, [destination]);
  };

  let hub: AudioContext | null = null;
  let mixer: GainNode;
  let micOut: MediaStreamAudioDestinationNode;
  let silentFrames = SILENT_FRAMES_KEPT;
  /** The taps that are not at zero. */
  const openTaps = new Set<Tap>();
  const reportedSources = new Set<string>();
  const peakOf = (samples: Float32Array): number => {
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    return peak;
  };
  const heardFrom = (): string => {
    const heard: string[] = [];
    const samples = new Float32Array(FRAME_SAMPLES);
    setForEach(openTaps, ({ kind, meter }) => {
      meter.getFloatTimeDomainData(samples);
      if (peakOf(samples) >= SILENT_PEAK) heard.push(kind);
    });
    return heard.sort().join("+");
  };

  const sendFrame = (samples: Float32Array): void => {
    silentFrames = peakOf(samples) < SILENT_PEAK ? silentFrames + 1 : 0;
    if (silentFrames > SILENT_FRAMES_KEPT) return;
    const audio = encodeVoiceSamples(samples);
    const from = heardFrom();
    if (from === "" || setHas(reportedSources, from)) return send({ audio });
    setAdd(reportedSources, from);
    send({ audio, from });
  };
  /**
   * All that is heard, once and in its order, however late this page has time for it. A ScriptProcessor has two
   * buffers that are written over meanwhile: a busy page then missed one and sent the next twice, every third in
   * a conversation on the real page. A worklet would need a script that Claude's page may not allow.
   */
  const sendAll = async (track: MediaStreamTrack): Promise<void> => {
    const reader = new NativeTrackReader({
      track,
      maxBufferSize: MOST_WAITING,
    }).readable.getReader();
    const frame = new Float32Array(FRAME_SAMPLES);
    let filled = 0;
    /** The answers come in the order of the questions, and each is used up before the next. */
    const take = async (): Promise<void> => {
      for (;;) {
        const { done, value: piece } = await reader.read();
        if (done) return;
        let samples = new Float32Array(piece.numberOfFrames);
        piece.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
        piece.close();
        while (samples.length > 0) {
          const part = samples.subarray(0, FRAME_SAMPLES - filled);
          frame.set(part, filled);
          filled += part.length;
          samples = samples.subarray(part.length);
          if (filled < FRAME_SAMPLES) continue;
          filled = 0;
          sendFrame(frame);
        }
      }
    };
    await Promise.all(Array.from({ length: ASKED_AT_ONCE }, take));
  };

  const getHub = (): AudioContext => {
    if (hub !== null) return hub;
    hub = new NativeAudioContext({ sampleRate: VOICE_SAMPLE_RATE, latencyHint: "interactive" });
    mixer = hub.createGain();
    micOut = hub.createMediaStreamDestination();
    const heard = hub.createMediaStreamDestination();
    heard.channelCount = 1;
    connectNode(mixer, heard);
    void sendAll(heard.stream.getAudioTracks()[0]!);
    void hub.resume();
    return hub;
  };

  const createTap = (kind: Tap["kind"]): Tap => {
    const tap = { kind, gain: getHub().createGain(), meter: getHub().createAnalyser() };
    tap.meter.fftSize = FRAME_SAMPLES;
    connectNode(tap.gain, mixer);
    connectNode(tap.gain, tap.meter);
    return tap;
  };
  const setLevel = (tap: Tap, level: number): void => {
    tap.gain.gain.value = level;
    if (level > 0) setAdd(openTaps, tap);
    else setDelete(openTaps, tap);
  };

  // Each sound goes to the mixer as often as the browser itself would play it. Pages that play a
  // voice combine Web Audio with an <audio> element, one of them silent, for echo cancelling or to
  // choose the output: only what would be heard here is sent, or every word is heard twice.

  // Sound made with Web Audio: whatever reaches a context's output also reaches the mixer.
  const contextOutputs = new WeakMap<BaseAudioContext, MediaStreamAudioDestinationNode>();
  const outputOf = (context: BaseAudioContext): MediaStreamAudioDestinationNode | null => {
    if (context instanceof NativeOffline || context === hub) return null;
    let output = weakMapGet(contextOutputs, context);
    if (output === undefined) {
      output = (context as AudioContext).createMediaStreamDestination();
      weakMapSet(contextOutputs, context, output);
      const tap = createTap("context");
      connectNode(getHub().createMediaStreamSource(output.stream), tap.gain);
      // A context may render for its streams alone, its own output switched off (setSinkId).
      const update = () => {
        const { sinkId } = context as BaseAudioContext & { sinkId?: string | { type: "none" } };
        setLevel(tap, typeof sinkId === "object" || context.state === "closed" ? 0 : 1);
      };
      update();
      context.addEventListener("sinkchange", update);
      context.addEventListener("statechange", update);
    }
    return output;
  };
  const connect = function (this: AudioNode, ...args: unknown[]): unknown {
    const result = apply(nativeConnect, this, args);
    // Made with its constructor, which is not replaced.
    if (this instanceof NativeElementSource) routeElement(this.mediaElement);
    if (args[0] instanceof NativeDestination) {
      const output = outputOf(this.context);
      if (output !== null) apply(nativeConnect, this, [output, args[1] ?? 0]);
    }
    return result;
  };
  target.AudioNode.prototype.connect = masked(
    "connect",
    connect,
    nativeConnect,
  ) as typeof AudioNode.prototype.connect;
  const disconnect = function (this: AudioNode, ...args: unknown[]): unknown {
    if (args[0] instanceof NativeDestination) {
      const output = weakMapGet(contextOutputs, this.context);
      try {
        if (output !== undefined)
          apply(nativeDisconnect, this, args[1] === undefined ? [output] : [output, args[1]]);
      } catch {
        // It was not connected to it, which leaves nothing to undo.
      }
    }
    return apply(nativeDisconnect, this, args);
  };
  target.AudioNode.prototype.disconnect = masked(
    "disconnect",
    disconnect,
    nativeDisconnect,
  ) as typeof AudioNode.prototype.disconnect;

  // Sound from media elements, unless the page routes the element through Web Audio above.
  const elementUpdates = new WeakMap<HTMLMediaElement, () => void>();
  const routedElements = new WeakSet<HTMLMediaElement>();
  const routeElement = (element: HTMLMediaElement): void => {
    weakSetAdd(routedElements, element);
    weakMapGet(elementUpdates, element)?.();
  };
  const nativeElementSource = target.AudioContext.prototype.createMediaElementSource;
  target.AudioContext.prototype.createMediaElementSource = masked(
    "createMediaElementSource",
    function (this: AudioContext, element: HTMLMediaElement) {
      routeElement(element);
      return apply(nativeElementSource, this, [element]) as MediaElementAudioSourceNode;
    },
    nativeElementSource,
  );
  /** Follows what the element plays and how loud, from now on. Never throws: playback goes on. */
  const tapElement = (element: HTMLMediaElement): void => {
    const known = weakMapGet(elementUpdates, element);
    if (known !== undefined) return known();
    if (weakSetHas(routedElements, element)) return;
    const { captureStream } = element as HTMLMediaElement & { captureStream?(): MediaStream };
    if (captureStream === undefined) return;
    let tap: Tap | null = null;
    let captured: MediaStream | null = null;
    let stream: MediaStream | null = null;
    let track: MediaStreamTrack | undefined;
    let source: AudioNode | null = null;
    /**
     * The page's own stream, or the captured sound of a file. Capturing an element that plays a
     * stream gives the first one's tracks for good, and stops them when the element gets another.
     */
    const played = (): MediaStream | null => {
      if (element.srcObject instanceof NativeMediaStream) return element.srcObject;
      if (element.currentSrc === "") return null;
      return (captured ??= apply(captureStream, element, []) as MediaStream);
    };
    const follow = () => {
      const next = played();
      if (next !== stream) {
        for (const type of ["addtrack", "removetrack"]) {
          stream?.removeEventListener(type, update);
          next?.addEventListener(type, update);
        }
        stream = next;
      }
      const [first] = stream?.getAudioTracks() ?? [];
      if (first !== track) {
        if (source !== null) apply(nativeDisconnect, source, []);
        track = first;
        source =
          first === undefined
            ? null
            : getHub().createMediaStreamSource(new NativeMediaStream([first]));
        if (source !== null) connectNode(source, (tap ??= createTap("element")).gain);
      }
      if (tap === null) return;
      // A stream's tracks carry sound whether or not the element plays them.
      const silent = element.paused || element.muted || weakSetHas(routedElements, element);
      setLevel(tap, silent ? 0 : element.volume);
    };
    const update = () => {
      try {
        follow();
      } catch {
        // Playback matters more than hearing it here; the page must never see this fail.
      }
    };
    weakMapSet(elementUpdates, element, update);
    for (const type of ELEMENT_CHANGES) element.addEventListener(type, update);
    update();
  };
  // Elements that start by themselves (autoplay) with a file.
  const onPlay = (event: Event) => {
    if (event.target instanceof target.HTMLMediaElement) tapElement(event.target);
  };
  eachDocument((document) => document.addEventListener("play", onPlay, true));
  const nativePlay = target.HTMLMediaElement.prototype.play;
  target.HTMLMediaElement.prototype.play = masked(
    "play",
    function (this: HTMLMediaElement) {
      const playing = apply(nativePlay, this, []) as Promise<void>;
      tapElement(this);
      return playing;
    },
    nativePlay,
  );
  // WebRTC voice elements often receive srcObject with autoplay rather than an explicit play() call.
  const srcObjectDescriptor = Object.getOwnPropertyDescriptor(
    target.HTMLMediaElement.prototype,
    "srcObject",
  );
  if (srcObjectDescriptor?.set !== undefined) {
    const nativeSetSrcObject = srcObjectDescriptor.set;
    const setSrcObject = function (this: HTMLMediaElement, value: MediaProvider | null) {
      apply(nativeSetSrcObject, this, [value]);
      if (value !== null) tapElement(this);
    };
    replaceAccessor(
      target.HTMLMediaElement.prototype,
      "srcObject",
      { set: setSrcObject as unknown as (this: never, value: never) => void },
      mask,
    );
  }

  // The microphone.
  const randomHex = (bytes: number): string => {
    const buffer = new Uint8Array(bytes);
    target.crypto.getRandomValues(buffer);
    let hex = "";
    for (const byte of buffer) hex += byte.toString(16).padStart(2, "0");
    return hex;
  };
  const micDeviceId = randomHex(32);
  const micGroupId = randomHex(32);
  const MIC_LABEL = "Default - Microphone";
  const MIC_SAMPLE_RATE = 48_000;

  let micOpen = false;
  let micGrantedOnce = false;
  let micTracks = 0;
  const micWaiters: ((granted: boolean) => void)[] = [];
  const micStatuses = new Set<PermissionStatus>();
  const maskedDevices = new WeakSet<object>();
  let devicePrototypeHooked = false;
  const micQueue = createVoiceQueue(MIC_LEAD_S, MIC_MAX_LAG_S);

  const hookDeviceInfoPrototype = (): void => {
    if (devicePrototypeHooked) return;
    const proto = (target as unknown as { MediaDeviceInfo?: { prototype: MediaDeviceInfo } })
      .MediaDeviceInfo?.prototype;
    if (!proto) return;
    devicePrototypeHooked = true;
    const hookGetter = (key: "deviceId" | "groupId" | "label" | "kind", value: string) => {
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc?.get) return;
      const nativeGet = desc.get;
      const getter = function (this: MediaDeviceInfo): string {
        if (weakSetHas(maskedDevices, this)) return value;
        return apply(nativeGet, this, []) as string;
      };
      replaceAccessor(proto, key, { get: getter as unknown as (this: never) => unknown }, mask);
    };
    hookGetter("deviceId", micDeviceId);
    hookGetter("groupId", micGroupId);
    hookGetter("label", MIC_LABEL);
    hookGetter("kind", "audioinput");
    const nativeToJson = proto.toJSON;
    if (typeof nativeToJson === "function") {
      proto.toJSON = masked(
        "toJSON",
        function (this: MediaDeviceInfo) {
          if (weakSetHas(maskedDevices, this)) {
            return {
              deviceId: micDeviceId,
              kind: "audioinput",
              label: MIC_LABEL,
              groupId: micGroupId,
            };
          }
          return apply(nativeToJson, this, []);
        },
        nativeToJson,
      );
    }
  };
  const openMic = (): Promise<boolean> => {
    if (micOpen) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        answer(false);
        // A yes after this is for nobody.
        if (micWaiters.length === 0 && !micOpen) send({ mic: false });
      }, MIC_ANSWER_TIMEOUT_MS);
      const answer = (granted: boolean) => {
        clearTimeout(timer);
        const at = micWaiters.indexOf(answer);
        if (at >= 0) micWaiters.splice(at, 1);
        resolve(granted);
      };
      micWaiters.push(answer);
      if (micWaiters.length === 1) send({ mic: true });
    });
  };
  const trackStopped = (): void => {
    micTracks -= 1;
    if (micTracks > 0) return;
    micOpen = false;
    send({ mic: false });
  };
  /** Hardening: the microphone's tracks, masked so WebAudio destination strings never leak. */
  const issuedTracks = new WeakMap<MediaStreamTrack, { stopped: boolean }>();
  let trackPrototypeHooked = false;
  const hookTrackPrototype = (track: MediaStreamTrack): void => {
    if (trackPrototypeHooked) return;
    trackPrototypeHooked = true;
    const prototype = Object.getPrototypeOf(track) as MediaStreamTrack;
    const nativeStop = prototype.stop;
    prototype.stop = masked(
      "stop",
      function (this: MediaStreamTrack) {
        apply(nativeStop, this, []);
        const issued = weakMapGet(issuedTracks, this);
        if (issued === undefined || issued.stopped) return;
        issued.stopped = true;
        trackStopped();
      },
      nativeStop,
    );
    const nativeClone = prototype.clone;
    if (typeof nativeClone === "function") {
      prototype.clone = masked(
        "clone",
        function (this: MediaStreamTrack) {
          const cloned = apply(nativeClone, this, []) as MediaStreamTrack;
          const issued = weakMapGet(issuedTracks, this);
          if (issued !== undefined) {
            if (!issued.stopped) micTracks += 1;
            weakMapSet(issuedTracks, cloned, { stopped: issued.stopped });
          }
          return cloned;
        },
        nativeClone,
      );
    }
    const labelDescriptor = Object.getOwnPropertyDescriptor(prototype, "label");
    if (labelDescriptor?.get !== undefined) {
      const nativeGetLabel = labelDescriptor.get;
      const getLabel = function (this: MediaStreamTrack): string {
        if (weakMapHas(issuedTracks, this)) return MIC_LABEL;
        return apply(nativeGetLabel, this, []) as string;
      };
      replaceAccessor(
        prototype,
        "label",
        { get: getLabel as unknown as (this: never) => unknown },
        mask,
      );
    }
    const nativeGetSettings = prototype.getSettings;
    if (typeof nativeGetSettings === "function") {
      prototype.getSettings = masked(
        "getSettings",
        function (this: MediaStreamTrack): MediaTrackSettings {
          const settings = apply(nativeGetSettings, this, []) as MediaTrackSettings;
          if (!weakMapHas(issuedTracks, this)) return settings;
          return {
            ...settings,
            autoGainControl: true,
            channelCount: 1,
            deviceId: micDeviceId,
            echoCancellation: true,
            groupId: micGroupId,
            noiseSuppression: true,
            sampleRate: MIC_SAMPLE_RATE,
            sampleSize: 16,
          };
        },
        nativeGetSettings,
      );
    }
    const nativeGetCapabilities = (
      prototype as MediaStreamTrack & { getCapabilities?(): MediaTrackCapabilities }
    ).getCapabilities;
    if (typeof nativeGetCapabilities === "function") {
      prototype.getCapabilities = masked(
        "getCapabilities",
        function (this: MediaStreamTrack): MediaTrackCapabilities {
          const capabilities = apply(nativeGetCapabilities, this, []) as MediaTrackCapabilities;
          if (!weakMapHas(issuedTracks, this)) return capabilities;
          return {
            ...capabilities,
            autoGainControl: [true, false],
            channelCount: { max: 1, min: 1 },
            deviceId: micDeviceId,
            echoCancellation: [true, false],
            groupId: micGroupId,
            noiseSuppression: [true, false],
            sampleRate: { max: MIC_SAMPLE_RATE, min: MIC_SAMPLE_RATE },
            sampleSize: { max: 16, min: 16 },
          };
        },
        nativeGetCapabilities,
      );
    }
  };
  const issueTrack = (): MediaStreamTrack => {
    getHub();
    const raw = micOut.stream.getAudioTracks()[0]!;
    hookTrackPrototype(raw);
    const track = raw.clone();
    micTracks += 1;
    weakMapSet(issuedTracks, track, { stopped: false });
    return track;
  };
  const devices = target.navigator.mediaDevices as MediaDevices | undefined;
  const NativeMediaDevices = (target as unknown as { MediaDevices?: Function }).MediaDevices;
  if (devices !== undefined) {
    const rawGetUserMedia = devices.getUserMedia;
    const getUserMedia = async function (
      this: MediaDevices,
      constraints?: MediaStreamConstraints,
    ): Promise<MediaStream> {
      const validReceiver =
        typeof NativeMediaDevices === "function"
          ? this instanceof NativeMediaDevices
          : this === devices;
      if (!validReceiver || !constraints?.audio) {
        // eslint-disable-next-line prefer-rest-params
        return apply(rawGetUserMedia, this, arguments) as Promise<MediaStream>;
      }
      // The picture first: where there is none the page gets nothing, and nobody is asked to speak.
      const stream = constraints.video
        ? await (apply(rawGetUserMedia, this, [
            { video: constraints.video },
          ]) as Promise<MediaStream>)
        : new NativeMediaStream();
      if (!(await openMic())) {
        for (const track of stream.getTracks()) track.stop();
        throw new target.DOMException("The microphone was not allowed", "NotAllowedError");
      }
      stream.addTrack(issueTrack());
      return stream;
    };
    // Hardening: on the prototype, where the browser has it, and looking like its own method.
    const owner = Object.getPrototypeOf(devices) as MediaDevices | null;
    if (mask !== undefined && owner !== null && typeof owner.getUserMedia === "function")
      owner.getUserMedia = masked("getUserMedia", getUserMedia, owner.getUserMedia);
    else devices.getUserMedia = getUserMedia;

    if (mask !== undefined && typeof devices.enumerateDevices === "function") {
      const rawEnumerate = devices.enumerateDevices;
      const enumerateDevices = async function (this: MediaDevices): Promise<MediaDeviceInfo[]> {
        // eslint-disable-next-line prefer-rest-params
        const list = await (apply(rawEnumerate, this, arguments) as Promise<MediaDeviceInfo[]>);
        if (!micGrantedOnce) return list;
        hookDeviceInfoPrototype();
        const existingAudio = list.find((item) => item.kind === "audioinput");
        if (existingAudio) {
          weakSetAdd(maskedDevices, existingAudio);
          return list;
        }
        const proto =
          (
            target as unknown as {
              InputDeviceInfo?: { prototype: object };
              MediaDeviceInfo?: { prototype: object };
            }
          ).InputDeviceInfo?.prototype ??
          (target as unknown as { MediaDeviceInfo?: { prototype: object } }).MediaDeviceInfo
            ?.prototype ??
          Object.prototype;
        const synthetic = Object.create(proto) as MediaDeviceInfo;
        weakSetAdd(maskedDevices, synthetic);
        return [synthetic, ...list];
      };
      if (owner !== null && typeof owner.enumerateDevices === "function")
        owner.enumerateDevices = masked(
          "enumerateDevices",
          enumerateDevices,
          owner.enumerateDevices,
        );
      else devices.enumerateDevices = enumerateDevices;
    }
  }
  const permissionsProto = (target as unknown as { Permissions?: { prototype: Permissions } })
    .Permissions?.prototype;
  let micStatusProtoHooked = false;
  if (
    mask !== undefined &&
    permissionsProto !== undefined &&
    typeof permissionsProto.query === "function"
  ) {
    const nativeQuery = permissionsProto.query;
    const query = function (this: Permissions, descriptor: PermissionDescriptor) {
      // eslint-disable-next-line prefer-rest-params
      const result = apply(nativeQuery, this, arguments) as Promise<PermissionStatus>;
      const name = (descriptor as { name?: unknown } | null | undefined)?.name;
      if (name !== "microphone") return result;
      return result.then((status) => {
        const statusProto = Object.getPrototypeOf(status) as object | null;
        const protoDesc = statusProto
          ? Object.getOwnPropertyDescriptor(statusProto, "state")
          : undefined;
        if (statusProto !== null && typeof protoDesc?.get === "function") {
          if (!micStatusProtoHooked) {
            micStatusProtoHooked = true;
            const prevGet = protoDesc.get;
            mask.accessor(statusProto, "state", {
              get: function (this: PermissionStatus) {
                if (setHas(micStatuses, this) && micGrantedOnce) return "granted";
                return apply(prevGet, this, []);
              } as unknown as (this: never) => unknown,
            });
          }
        }
        setAdd(micStatuses, status);
        return status;
      });
    };
    permissionsProto.query = masked("query", query, nativeQuery);
  }
  const onPageHide = () => {
    if (micOpen) send({ mic: false });
  };
  eachDocument(() => target.addEventListener("pagehide", onPageHide));

  return {
    receive(value) {
      const message = value as Partial<{ state: boolean; pcm: string }>;
      if (typeof message.state === "boolean") {
        if (message.state && micWaiters.length === 0 && micTracks === 0) {
          // Asked for by who waits no longer, or by the page before this one.
          micOpen = false;
          return send({ mic: false });
        }
        micOpen = message.state;
        if (message.state && !micGrantedOnce) {
          micGrantedOnce = true;
          hookDeviceInfoPrototype();
          for (const status of micStatuses) {
            try {
              apply(nativeDispatchEvent, status, [new NativeEvent("change")]);
            } catch {
              // Ignore detached status listeners.
            }
          }
        }
        for (const answer of [...micWaiters]) answer(message.state);
        return;
      }
      if (typeof message.pcm !== "string" || !micOpen) return;
      const context = getHub();
      const samples = decodeVoiceSamples(message.pcm);
      micQueue.add(context.currentTime, samples, () => {
        const buffer = context.createBuffer(1, samples.length, VOICE_SAMPLE_RATE);
        buffer.copyToChannel(samples, 0);
        const source = context.createBufferSource();
        source.buffer = buffer;
        connectNode(source, micOut);
        return source;
      });
    },
  };
}
