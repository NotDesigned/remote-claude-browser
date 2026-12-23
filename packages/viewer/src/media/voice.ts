/**
 * The viewer's side of Claude's microphone and sound: it records from this device when the remote
 * page asks to, and plays what the remote page plays. See agent/src/voice.ts for the other side.
 *
 * Echo: this device's speaker plays Claude's voice while its microphone listens, so the voice
 * reaches the microphone again unless the device's echo canceller removes it. Echo cancellers only
 * remove what they know is being played. Phones (iOS above all) and Chrome reliably know about a
 * WebRTC remote track played by a media element of the page that holds the microphone; sound a
 * page plays straight through Web Audio is not reliably among it. So the sound is decoded with Web
 * Audio as before, but leaves through a WebRTC connection this page makes to itself and is played
 * by an <audio> element in this document. Where that connection cannot be made, the sound plays
 * through Web Audio directly and the microphone is held back while it plays (half duplex): Claude
 * cannot be interrupted by voice then, but it no longer hears itself.
 */
import type { TabId, Up } from "@mirror/protocol";
import {
  VOICE_SAMPLE_RATE,
  createVoiceQueue,
  decodeVoiceSamples,
  encodeVoiceSamples,
} from "@mirror/protocol";

const CAPTURE_FRAME_SAMPLES = 2048;
/** Sound starts this far ahead, to ride out uneven arrival. */
const PLAY_LEAD_S = 0.15;
/** Later than this and answering in time matters more than playing everything. */
const PLAY_MAX_LAG_S = 2;
/** Without the WebRTC path by then, the sound plays through Web Audio directly. */
const LOOPBACK_TIMEOUT_MS = 5_000;
/** Direct playback holds the microphone back this long after the sound, for the room's tail. */
const HALF_DUPLEX_TAIL_S = 0.3;

/**
 * The microphone is asked for with the browser's voice processing on. Echo cancellation is what
 * keeps Claude from hearing itself; nothing here may turn it, or the processing it comes with, off.
 */
export const MIC_CONSTRAINTS: MediaTrackConstraints = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
});

/** Averages down to the voice rate, keeping its place between frames. */
export function createDownsampler(fromRate: number, toRate: number) {
  const step = fromRate / toRate;
  let carrySum = 0;
  let carryCount = 0;
  let position = 0;
  return (input: Float32Array): Float32Array => {
    if (fromRate === toRate) return input.slice();
    const output = new Float32Array(Math.ceil((input.length + carryCount) / step) + 1);
    let written = 0;
    for (const sample of input) {
      carrySum += sample;
      carryCount += 1;
      position += 1;
      if (position >= step) {
        output[written++] = carrySum / carryCount;
        carrySum = 0;
        carryCount = 0;
        position -= step;
      }
    }
    return output.subarray(0, written);
  };
}

type VoiceUp = Extract<Up, { t: "mic-pcm" | "mic-state" }>;

/** How the remote page's sound reaches the speaker. */
export type VoiceRoute = "pending" | "webrtc" | "direct";

export interface VoiceLink {
  setSender(send: ((message: VoiceUp) => void) | null): void;
  play(encoded: string): void;
  setMic(tab: TabId, on: boolean): void;
  /** Browsers only start sound from a user's action, so every action tries again. */
  unlock(): void;
  /** For tests and diagnostics. */
  route(): VoiceRoute;
  dispose(): void;
}

/** What the link uses from the browser; tests pass their own. */
export interface VoiceEnv {
  createContext(): AudioContext;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  /** Null where the browser has no WebRTC. */
  createPeer: (() => RTCPeerConnection) | null;
  createStream(tracks: MediaStreamTrack[]): MediaStream;
  document: Document;
  /** Safari's navigator.audioSession, where there is one. */
  audioSession?: { type: string } | undefined;
}

function browserEnv(): VoiceEnv {
  const nav = navigator as Navigator & { audioSession?: { type: string } };
  return {
    createContext: () => new AudioContext({ latencyHint: "interactive" }),
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createPeer:
      typeof RTCPeerConnection === "function"
        ? () => new RTCPeerConnection({ iceServers: [] })
        : null,
    createStream: (tracks) => new MediaStream(tracks),
    document,
    audioSession: nav.audioSession,
  };
}

interface Loopback {
  close(): void;
}

/**
 * Sends `track` through two peer connections inside this page and hands the received track over
 * once it flows. Only host candidates are involved, and nothing leaves the device.
 */
function startLoopback(
  createPeer: () => RTCPeerConnection,
  track: MediaStreamTrack,
  stream: MediaStream,
  onReady: (track: MediaStreamTrack) => void,
  onFail: () => void,
): Loopback {
  const sender = createPeer();
  const receiver = createPeer();
  let closed = false;
  let ready = false;
  let received: MediaStreamTrack | null = null;
  let connected = false;
  const settle = () => {
    if (closed || ready || received === null || !connected) return;
    ready = true;
    onReady(received);
  };
  /** Before or after it is ready: the sound must not stay on a path that no longer carries it. */
  const fail = () => {
    if (closed) return;
    closed = true;
    sender.close();
    receiver.close();
    onFail();
  };
  sender.onicecandidate = (event) => {
    if (event.candidate) void receiver.addIceCandidate(event.candidate).catch(() => undefined);
  };
  receiver.onicecandidate = (event) => {
    if (event.candidate) void sender.addIceCandidate(event.candidate).catch(() => undefined);
  };
  receiver.ontrack = (event) => {
    received = event.track;
    settle();
  };
  // ICE state rather than connectionState: older Safari only has this one.
  receiver.oniceconnectionstatechange = () => {
    const state = receiver.iceConnectionState;
    if (state === "connected" || state === "completed") {
      connected = true;
      settle();
    } else if (state === "failed") fail();
  };
  sender.addTrack(track, stream);
  void (async () => {
    const offer = await sender.createOffer();
    await sender.setLocalDescription(offer);
    await receiver.setRemoteDescription(offer);
    const answer = await receiver.createAnswer();
    await receiver.setLocalDescription(answer);
    await sender.setRemoteDescription(answer);
  })().catch(fail);
  return {
    close() {
      closed = true;
      sender.close();
      receiver.close();
    },
  };
}

export function createVoiceLink(env: VoiceEnv = browserEnv()): VoiceLink {
  let send: ((message: VoiceUp) => void) | null = null;
  let context: AudioContext | null = null;
  /** Every sound goes here, then into the WebRTC path and, while that is not up, the speaker. */
  let output: GainNode | null = null;
  let outbound: MediaStreamAudioDestinationNode | null = null;
  let routeNow: VoiceRoute = "pending";
  let loopback: Loopback | null = null;
  let loopbackTimer: ReturnType<typeof setTimeout> | null = null;
  let element: HTMLAudioElement | null = null;
  /** On the clock of `context`, and made with it. */
  let queue = createVoiceQueue(PLAY_LEAD_S, PLAY_MAX_LAG_S);
  let wantedTab: TabId | null = null;
  let stopCapture: (() => void) | null = null;
  let sessionTypeBefore: string | null = null;

  const playElement = () => {
    if (element === null) return;
    void element.play()?.catch(() => {
      // Refused without a user's action: the next one tries again.
    });
  };

  const clearTimer = () => {
    if (loopbackTimer !== null) clearTimeout(loopbackTimer);
    loopbackTimer = null;
  };

  /** Whether `output` also goes straight to the speaker. */
  let speakerDirect = false;
  const toSpeaker = (on: boolean) => {
    if (context === null || output === null || speakerDirect === on) return;
    speakerDirect = on;
    if (on) output.connect(context.destination);
    else output.disconnect(context.destination);
  };

  const closeLoopback = () => {
    clearTimer();
    loopback?.close();
    loopback = null;
    element?.remove();
    element = null;
  };

  const goDirect = () => {
    closeLoopback();
    if (context === null) return;
    routeNow = "direct";
    toSpeaker(true);
  };

  const goWebRtc = (received: MediaStreamTrack) => {
    clearTimer();
    if (context === null || output === null) return;
    const audio = env.document.createElement("audio");
    audio.autoplay = true;
    audio.setAttribute("playsinline", "");
    audio.hidden = true;
    audio.srcObject = env.createStream([received]);
    env.document.body.append(audio);
    element = audio;
    routeNow = "webrtc";
    toSpeaker(false);
    playElement();
  };

  /**
   * Made when there is sound to play or the microphone opens, not before: most visits never use
   * voice. Safari may only offer the candidates it needs once the microphone is allowed, so opening
   * the microphone tries again after a failure.
   */
  const tryLoopback = () => {
    if (routeNow === "webrtc" || loopback !== null || outbound === null) return;
    const createPeer = env.createPeer;
    const track = outbound.stream.getAudioTracks()[0];
    if (createPeer === null || track === undefined) {
      goDirect();
      return;
    }
    try {
      loopback = startLoopback(createPeer, track, outbound.stream, goWebRtc, goDirect);
    } catch {
      goDirect();
      return;
    }
    if (routeNow === "pending") loopbackTimer = setTimeout(goDirect, LOOPBACK_TIMEOUT_MS);
  };

  /**
   * One context for playing and recording, so a phone has a single audio session to settle. Until
   * the WebRTC path is up, sound plays straight to the speaker and the microphone is held meanwhile.
   */
  const getContext = (): AudioContext => {
    if (context === null) {
      context = env.createContext();
      queue = createVoiceQueue(PLAY_LEAD_S, PLAY_MAX_LAG_S);
      output = context.createGain();
      outbound = context.createMediaStreamDestination();
      output.connect(outbound);
      speakerDirect = false;
      routeNow = "pending";
      toSpeaker(true);
    }
    if (context.state !== "running") void context.resume();
    return context;
  };

  /** Only direct playback, which the echo canceller may not know about, holds the microphone. */
  const holdMic = (): boolean =>
    routeNow !== "webrtc" &&
    context !== null &&
    context.currentTime < queue.endsAt() + HALF_DUPLEX_TAIL_S;

  const setSession = (type: string | null) => {
    const session = env.audioSession;
    if (session === undefined) return;
    try {
      if (type !== null) {
        sessionTypeBefore ??= session.type;
        session.type = type;
      } else if (sessionTypeBefore !== null) {
        session.type = sessionTypeBefore;
        sessionTypeBefore = null;
      }
    } catch {
      // An older Safari without the type it was given keeps choosing by itself.
    }
  };

  const startCapture = async (tab: TabId): Promise<void> => {
    let stream: MediaStream;
    try {
      stream = await env.getUserMedia({ audio: { ...MIC_CONSTRAINTS } });
    } catch {
      if (wantedTab === tab) wantedTab = null;
      send?.({ t: "mic-state", tab, ok: false });
      return;
    }
    if (wantedTab !== tab) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    // Safari: a voice call's session, whose processing cancels what this device plays.
    setSession("play-and-record");
    const capture = getContext();
    tryLoopback();
    const source = capture.createMediaStreamSource(stream);
    const processor = capture.createScriptProcessor(CAPTURE_FRAME_SAMPLES, 1, 1);
    const downsample = createDownsampler(capture.sampleRate, VOICE_SAMPLE_RATE);
    processor.onaudioprocess = (event) => {
      const samples = downsample(event.inputBuffer.getChannelData(0));
      if (samples.length === 0 || holdMic()) return;
      send?.({ t: "mic-pcm", tab, pcm: encodeVoiceSamples(samples) });
    };
    source.connect(processor);
    // A processor only runs while connected to an output; it writes nothing to it.
    processor.connect(capture.destination);
    stopCapture = () => {
      processor.onaudioprocess = null;
      processor.disconnect();
      source.disconnect();
      for (const track of stream.getTracks()) track.stop();
      setSession(null);
    };
    send?.({ t: "mic-state", tab, ok: true });
  };

  const endCapture = () => {
    wantedTab = null;
    stopCapture?.();
    stopCapture = null;
  };

  return {
    setSender(next) {
      send = next;
      // Without the connection nothing can leave this device, so the microphone goes off too, and
      // the WebRTC path until there is sound again.
      if (next !== null) return;
      endCapture();
      closeLoopback();
      if (context !== null) {
        routeNow = "pending";
        toSpeaker(true);
      }
    },
    play(encoded) {
      const player = getContext();
      if (routeNow === "pending") tryLoopback();
      const samples = decodeVoiceSamples(encoded);
      queue.add(player.currentTime, samples, () => {
        const buffer = player.createBuffer(1, samples.length, VOICE_SAMPLE_RATE);
        buffer.copyToChannel(samples, 0);
        const source = player.createBufferSource();
        source.buffer = buffer;
        source.connect(output!);
        return source;
      });
    },
    setMic(tab, on) {
      if (!on) {
        if (wantedTab === tab) endCapture();
        return;
      }
      if (wantedTab === tab) {
        if (stopCapture !== null) send?.({ t: "mic-state", tab, ok: true });
        return;
      }
      endCapture();
      wantedTab = tab;
      void startCapture(tab);
    },
    unlock() {
      getContext();
      playElement();
    },
    route: () => routeNow,
    dispose() {
      endCapture();
      closeLoopback();
      void context?.close();
      context = null;
      output = null;
      outbound = null;
      routeNow = "pending";
    },
  };
}
