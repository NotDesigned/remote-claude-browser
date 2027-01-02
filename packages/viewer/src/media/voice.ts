/**
 * The viewer's side of Claude's microphone and sound: it records from this device when the remote
 * page asks to (microphone.ts), and plays what the remote page plays. See agent/src/voice.ts for the
 * other side.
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
 *
 * Two audio contexts: one plays, for as long as this page is there, and the microphone has another
 * for each recording. In Safari all the sound of a context with a worklet is made on the worklet's
 * thread, which is no real-time one, and the thread of the sound waits for it each time (WebKit's
 * SharedAudioDestination::sharedRender): on a phone that is busy, what plays is in pieces.
 */
import {
  PAUSE_PEAK,
  VOICE_SAMPLE_RATE,
  createVoiceQueue,
  decodeVoiceSamples,
  type LoopbackState,
  type TabId,
} from "@mirror/protocol";
import { createMicrophone, isCutOff, wake, type Recorder, type VoiceUp } from "./microphone";
import recorderScript from "./recorder.worklet.ts?worker&url";

/**
 * Sound starts this far ahead, to ride out uneven arrival: a page that draws without a graphics card, as Claude's
 * does in a conversation, hands it over two to four times a second.
 */
const PLAY_LEAD_S = 0.5;
/** Later than this and answering in time matters more than playing everything. */
const PLAY_MAX_LAG_S = 2.5;
/** Without the WebRTC path by then, the sound plays through Web Audio directly. */
const LOOPBACK_TIMEOUT_MS = 5_000;
/** Direct playback holds the microphone back this long after the sound, for the room's tail. */
const HALF_DUPLEX_TAIL_S = 0.3;
/** How often the clock of the context is looked at while it plays; standing for two of them, it is dead. */
const CLOCK_MS = 500;
/** With the microphone on it is waited for longer: a headset changes its ways as that opens. */
const STILL_LOOKS = 2;
const STILL_LOOKS_RECORDING = 4;
const MOST_DROPPED = 4;
/**
 * The rate at which Safari records. Its contexts with the same rate share one output and its thread, so the
 * microphone's has one that no device has, and nothing else here. Three times the voice's: every sample sent is
 * the average of as many.
 */
const SAFARI_MIC_RATE = 3 * VOICE_SAMPLE_RATE;

/** How the remote page's sound reaches the speaker. */
export type VoiceRoute = "pending" | "webrtc" | "direct";

export interface VoiceLink {
  setSender(send: ((message: VoiceUp) => void) | null): void;
  play(encoded: string): void;
  setMic(tab: TabId, on: boolean): void;
  /** Browsers only start sound from a user's action, so every action tries again. */
  unlock(): void;
  /** The page is in view again: what a phone left dead of it in the background is made anew. */
  seen(): void;
  /** For tests and diagnostics. */
  route(): VoiceRoute;
  dispose(): void;
}

/** What the link uses from the browser; tests pass their own. */
export interface VoiceEnv {
  /** To play in: no worklet may ever be in it. */
  createContext(): AudioContext;
  /** To record in. */
  createMicContext(): AudioContext;
  /** Has the recorder's script at hand, as the first recording does not wait for it then. */
  fetchRecorder(): void;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  /** Null where the browser has no WebRTC. */
  createPeer: (() => RTCPeerConnection) | null;
  createStream(tracks: MediaStreamTrack[]): MediaStream;
  createRecorder(context: AudioContext): Promise<Recorder>;
  document: Document;
  /** Safari's navigator.audioSession, where there is one. */
  audioSession?: AudioSession | undefined;
}

type AudioSession = { type: string; state?: string } & Partial<
  Pick<EventTarget, "addEventListener" | "removeEventListener">
>;

/** The one script that the page may load once it runs (main.tsx). */
export const RECORDER_ADDRESS = ((at) => at.origin + at.pathname)(
  new URL(recorderScript, globalThis.location?.href ?? "http://localhost"),
);

let isRecorderFetched = false;
/** Into the browser's cache, where it stays: each context loads it from there. */
async function fetchRecorder(): Promise<void> {
  if (isRecorderFetched) return;
  isRecorderFetched = true;
  try {
    const response = await fetch(recorderScript);
    await response.arrayBuffer();
    isRecorderFetched = response.ok;
  } catch {
    isRecorderFetched = false;
  }
}

async function createRecorder(context: AudioContext): Promise<Recorder> {
  await context.audioWorklet.addModule(recorderScript);
  const node = new AudioWorkletNode(context, "recorder", {
    numberOfInputs: 1,
    channelCount: 1,
    channelCountMode: "explicit",
  });
  const recorder: Recorder = { node, onPiece: null };
  node.port.onmessage = ({ data }: MessageEvent<{ samples: Float32Array; at: number }>) =>
    recorder.onPiece?.(data.samples, data.at);
  return recorder;
}

function browserEnv(): VoiceEnv {
  const nav = navigator as Navigator & { audioSession?: AudioSession };
  return {
    createContext: () => new AudioContext({ latencyHint: "interactive" }),
    createMicContext: () =>
      new AudioContext({
        latencyHint: "interactive",
        // Elsewhere the device's own: Firefox does not take a stream of another rate.
        ...(nav.audioSession !== undefined && { sampleRate: SAFARI_MIC_RATE }),
      }),
    fetchRecorder: () => void fetchRecorder(),
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createPeer:
      typeof RTCPeerConnection === "function"
        ? () => new RTCPeerConnection({ iceServers: [] })
        : null,
    createStream: (tracks) => new MediaStream(tracks),
    createRecorder,
    document,
    audioSession: nav.audioSession,
  };
}

interface Loopback {
  isUp(): boolean;
  /** How far it came, for the gateway's log. */
  state(): LoopbackState;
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
  const candidates = { sender: 0, receiver: 0 };
  const isUp = () => /^(connected|completed)$/.test(receiver.iceConnectionState);
  /** As it stood when it was given up: closed, it would say no more than that. */
  let last: LoopbackState | null = null;
  const state = () => last ?? { ice: receiver.iceConnectionState, ...candidates };
  const settle = () => {
    if (closed || ready || received === null || !connected) return;
    ready = true;
    onReady(received);
  };
  /** Before or after it is ready: the sound must not stay on a path that no longer carries it. */
  const fail = () => {
    if (closed) return;
    last = state();
    closed = true;
    sender.close();
    receiver.close();
    onFail();
  };
  /**
   * The addresses of one end go to the other, once that has the description they belong to: it refuses them
   * before, and there are only one or two. Gives what to call then.
   */
  const introduce = (
    end: keyof typeof candidates,
    from: RTCPeerConnection,
    to: RTCPeerConnection,
  ) => {
    const waiting: RTCIceCandidate[] = [];
    let isKnown = false;
    const give = (candidate: RTCIceCandidate) =>
      void to.addIceCandidate(candidate).catch(() => undefined);
    from.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      candidates[end] += 1;
      if (isKnown) give(candidate);
      else waiting.push(candidate);
    };
    return () => {
      isKnown = true;
      waiting.splice(0).forEach(give);
    };
  };
  const senderIsKnown = introduce("sender", sender, receiver);
  const receiverIsKnown = introduce("receiver", receiver, sender);
  receiver.ontrack = (event) => {
    received = event.track;
    settle();
  };
  // ICE state rather than connectionState: older Safari only has this one.
  receiver.oniceconnectionstatechange = () => {
    if (isUp()) {
      connected = true;
      settle();
    } else if (receiver.iceConnectionState === "failed") fail();
  };
  sender.addTrack(track, stream);
  void (async () => {
    const offer = await sender.createOffer();
    await sender.setLocalDescription(offer);
    await receiver.setRemoteDescription(offer);
    senderIsKnown();
    const answer = await receiver.createAnswer();
    await receiver.setLocalDescription(answer);
    await sender.setRemoteDescription(answer);
    receiverIsKnown();
  })().catch(fail);
  return {
    isUp,
    state,
    close() {
      last = state();
      closed = true;
      sender.close();
      receiver.close();
    },
  };
}

/** `onMicSilent`: the microphone is on and gives nothing but silence, or no longer. */
export function createVoiceLink(
  onMicSilent: (silent: boolean) => void = () => undefined,
  env: VoiceEnv = browserEnv(),
): VoiceLink {
  let send: ((message: VoiceUp) => void) | null = null;
  let context: AudioContext | null = null;
  /** Every sound goes here, then into the WebRTC path and, while that is not up, the speaker. */
  let output: GainNode | null = null;
  let outbound: MediaStreamAudioDestinationNode | null = null;
  let routeNow: VoiceRoute = "pending";
  let loopback: Loopback | null = null;
  /** Of the last that was given up. */
  let loopbackEnded: LoopbackState | undefined;
  let loopbackTimer: ReturnType<typeof setTimeout> | null = null;
  let element: HTMLAudioElement | null = null;
  /** On the clock of `context`, and made with it. */
  let queue = createVoiceQueue(PLAY_LEAD_S, PLAY_MAX_LAG_S);
  /** When the last of it that can be heard ends: the page sends the quiet around its sounds as well. */
  let heardUntil = 0;
  let sessionTypeBefore: string | null = null;
  let clockTimer: ReturnType<typeof setTimeout> | null = null;
  /** Its clock at the last look, and for how many looks that has stood. */
  let clock = 0;
  let still = 0;
  /** Contexts thrown away in a row, as their clock stood. */
  let dropped = 0;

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
    loopbackEnded = loopback?.state() ?? loopbackEnded ?? { ice: "none", sender: 0, receiver: 0 };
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
    // Also with the sound direct already: one that hangs may never fail, and would be the last one tried.
    loopbackTimer = setTimeout(goDirect, LOOPBACK_TIMEOUT_MS);
  };

  /**
   * The one that plays. Until the WebRTC path is up, sound plays straight to the speaker and the
   * microphone is held meanwhile.
   */
  const getContext = (): AudioContext => {
    if (context === null) {
      context = env.createContext();
      queue = createVoiceQueue(PLAY_LEAD_S, PLAY_MAX_LAG_S);
      heardUntil = still = 0;
      output = context.createGain();
      outbound = context.createMediaStreamDestination();
      output.connect(outbound);
      speakerDirect = false;
      routeNow = "pending";
      toSpeaker(true);
    }
    wake(context);
    return context;
  };

  const isPlaying = () => context !== null && context.currentTime < queue.endsAt();
  /** Only direct playback, which the echo canceller may not know about, holds the microphone. */
  const holdMic = (agoS: number): boolean =>
    routeNow !== "webrtc" &&
    context !== null &&
    // One that stands still is not heard, whatever waits in it; it may go on before the next look.
    context.state === "running" &&
    (still === 0 || context.currentTime !== clock) &&
    // Nothing was played in one that is new, with its clock near 0.
    heardUntil > 0 &&
    // What was late may have been given up since.
    context.currentTime - agoS < Math.min(heardUntil, queue.endsAt()) + HALF_DUPLEX_TAIL_S;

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

  /** The next sound, or the microphone, gets another. */
  const dropContext = () => {
    if (context === null) return;
    closeLoopback();
    void context.close().catch(() => undefined);
    context = output = outbound = null;
    routeNow = "pending";
  };

  const isHidden = () => env.document.visibilityState === "hidden";
  const microphone = createMicrophone({
    getUserMedia: env.getUserMedia,
    send: (message) => send?.(message),
    createContext: env.createMicContext,
    route: () => routeNow,
    loopback: () => (routeNow === "webrtc" ? undefined : (loopback?.state() ?? loopbackEnded)),
    isHeld: holdMic,
    recorder: env.createRecorder,
    recording(on) {
      // Safari: a voice call's session, whose processing cancels what this device plays.
      setSession(on ? "play-and-record" : null);
      if (!on) return;
      try {
        getContext();
        tryLoopback();
      } catch {
        // Nothing plays for now: the person is recorded all the same.
      }
    },
    isHidden,
    breaks: () => queue.breaks(),
    onSilent: onMicSilent,
  });

  /**
   * Whether what is played is heard: Safari can leave a context that says it runs while its clock stands.
   * `isBack`: the page is in view again, and one that does not go on by itself is no better.
   */
  const watchClock = (isBack = false) => {
    if (clockTimer !== null && !isBack) return;
    if (clockTimer !== null) clearTimeout(clockTimer);
    clock = context?.currentTime ?? 0;
    if (isBack) still = 0;
    const look = () => {
      clockTimer = null;
      if (context === null || isHidden()) return;
      const { state, currentTime } = context;
      const runs = state === "running";
      still = runs && currentTime !== clock ? 0 : still + 1;
      clock = currentTime;
      if (still === 0) dropped = 0;
      // Without a user's action yet, a context waits for one.
      if (!runs && !isBack) return void (still = 0);
      const most = microphone.isOn() ? STILL_LOOKS_RECORDING : STILL_LOOKS;
      if (still >= most && dropped < MOST_DROPPED) {
        dropped += 1;
        return dropContext();
      }
      if ((still > 0 && still < most) || (runs && isPlaying()))
        clockTimer = setTimeout(look, CLOCK_MS);
    };
    clockTimer = setTimeout(look, CLOCK_MS);
  };

  /** After a call, as Safari says, what was interrupted goes on once it is told to. */
  let isInterrupted = false;
  const onSession = () => {
    const was = isInterrupted;
    isInterrupted = env.audioSession?.state === "interrupted";
    if (!was || isInterrupted) return;
    // The call may have had the microphone meanwhile.
    microphone.seen();
    if (context === null) return;
    getContext();
    playElement();
  };
  env.audioSession?.addEventListener?.("statechange", onSession);

  return {
    setSender(next) {
      if (next !== null) return void (send = next);
      // Without the connection nothing can leave this device, so the microphone goes off too, and
      // the WebRTC path until there is sound again.
      microphone.end();
      send = null;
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
      if (samples.some((sample) => Math.abs(sample) >= PAUSE_PEAK)) heardUntil = queue.endsAt();
      watchClock();
    },
    setMic: microphone.set,
    unlock() {
      dropped = 0;
      env.fetchRecorder();
      microphone.touched();
      // One made as the person acts does start.
      if (context !== null && isCutOff(context)) dropContext();
      getContext();
      playElement();
    },
    seen() {
      dropped = 0;
      microphone.seen();
      if (context === null) return;
      if (routeNow === "webrtc" && loopback?.isUp() === false) {
        closeLoopback();
        routeNow = "pending";
        toSpeaker(true);
        if (microphone.isOn()) tryLoopback();
      }
      getContext();
      playElement();
      watchClock(true);
    },
    route: () => routeNow,
    dispose() {
      env.audioSession?.removeEventListener?.("statechange", onSession);
      microphone.end();
      if (clockTimer !== null) clearTimeout(clockTimer);
      dropContext();
    },
  };
}
