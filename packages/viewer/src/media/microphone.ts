/**
 * This device's microphone for the remote page: one capture at a time, which proves itself.
 *
 * A phone can leave all of it looking well while nothing comes. Safari's audio context may be
 * interrupted as the page goes to the background, or say afterwards that it runs while its clock
 * stands; the kind of audio session, and the rate of the device, change as the microphone opens;
 * the track may be muted or ended by another app. The microphone's light is on in each of these.
 * So it is looked at whether frames come: without any, they are recorded in a fresh context, then
 * the microphone is asked for again, a few times. A person is told of one that gives only silence.
 */
import {
  VOICE_SAMPLE_RATE,
  encodeVoiceSamples,
  type LoopbackState,
  type MicReport,
  type TabId,
  type Up,
} from "@mirror/protocol";

/** How often it is looked at. */
const LOOK_MS = 500;
/**
 * Without a frame for so many looks it is set up anew, each time after more of them, and no more after the
 * last until sound comes, the person touches the page or comes back to it. In a fresh context the first
 * time: a headset takes seconds to give its first sound, and begins again as it is asked again.
 */
const STALLED_LOOKS = [2, 10, 20, 40];
/** One that the device has ended, or muted, is not waited for. */
const CUT_LOOKS = 2;
/** Nothing but silence, for so many: the person is told, and the device asked again. */
const SILENT_LOOKS = 16;
/** The page waits for an answer no longer than a minute (agent/src/voice.ts): a later yes is for nobody. */
const LATE_MS = 55_000;
/** A question that has no answer for so long may never get one, and another is not to wait for it. */
const FORGOTTEN_MS = 10_000;
/** Less than one step of 16 bits, as of a microphone that is muted: a quiet room is louder. */
const SILENT_PEAK = 1e-5;
const LOUD_PEAK = 0.05;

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

export type VoiceUp = Extract<Up, { t: "mic-pcm" | "mic-state" }>;

/** What comes into `node`, in pieces: each once and in its order, however late this page has time for it. */
export interface Recorder {
  node: AudioNode;
  /** `at`: when it was recorded, on the context's clock, as it may be read much later. */
  onPiece: ((samples: Float32Array, at: number) => void) | null;
  /** Nothing more is recorded with it. */
  end(): void;
}

export interface MicrophoneOptions {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  send(message: VoiceUp): void;
  /** The context to record in; `fresh`: not the one there was. */
  context(fresh: boolean): AudioContext;
  /** Its script is loaded by then: at once but for the first time in a context. */
  recorder(within: AudioContext): Promise<Recorder>;
  /** How the page's sound is played, for the report. */
  route(): string;
  /** Why it is not the path that echo cancellers know. */
  loopback(): LoopbackState | undefined;
  /** What it heard then, on the clock of its context, is likely the page's own sound. */
  isHeld(at: number): boolean;
  /** The device is about to record, or no longer does. */
  recording(on: boolean): void;
  /** Nobody looks at the page: a computer's goes on in the background, a phone's may stand still. */
  isHidden(): boolean;
  /** How often what is heard has broken off, for the report. */
  breaks(): number;
  /** Something is heard in the context there is. */
  isPlaying(): boolean;
  /** It is on and gives nothing but silence, or is heard again. */
  onSilent(silent: boolean): void;
}

export interface Microphone {
  set(tab: TabId, on: boolean): void;
  end(): void;
  /** Frames are to come, which show how the context is as well. */
  isOn(): boolean;
  /** The person touched the page: what only starts from that, or `isDead`, is made anew. */
  touched(isDead: boolean): void;
  /** The page is in view again. */
  seen(): void;
}

/** What a tab asked for: the microphone is its own until it says that it is done, or another asks. */
interface Wanted {
  tab: TabId;
  /** It has been told that the microphone is on. */
  isTold: boolean;
  since: number;
  frames: number;
  held: number;
  peak: number;
  renewed: number;
}

export function createMicrophone(options: MicrophoneOptions): Microphone {
  let wanted: Wanted | null = null;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let unplug: (() => void) | null = null;
  /** The device is asked: one question at a time, whose answer is for who wants it by then. */
  let question: { since: number } | null = null;
  const isAsking = () => question !== null && Date.now() - question.since < FORGOTTEN_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Since the last look, and for how many looks there was nothing. */
  let came = { frames: 0, peak: 0 };
  let stalled = 0;
  let silent = 0;
  let hasSound = false;
  /** The context's clock at the last look, and whether it has gone on since the one before. */
  let clock = 0;
  let isRunning = false;
  let tries = 0;
  /** The person is told that it gives nothing. */
  let isSaid = false;
  const say = (silent: boolean) => {
    if (isSaid !== silent) options.onSilent((isSaid = silent));
  };

  const stopTracks = (given: MediaStream | null) => {
    for (const track of given?.getTracks() ?? []) track.stop();
  };
  const release = () => {
    unplug?.();
    unplug = null;
    stopTracks(stream);
    stream = null;
  };
  const watch = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(look, LOOK_MS);
  };

  /** One that cannot be recorded in this context is looked at as any other that gives nothing. */
  const record = (given: MediaStream, isFresh: boolean) => {
    watch();
    try {
      plug(given, isFresh);
    } catch {
      unplug = null;
    }
  };
  const plug = (given: MediaStream, isFresh: boolean) => {
    unplug?.();
    const within = (context = options.context(isFresh));
    const source = within.createMediaStreamSource(given);
    const downsample = createDownsampler(within.sampleRate, VOICE_SAMPLE_RATE);
    const onPiece = (piece: Float32Array, at: number) => {
      const samples = downsample(piece);
      if (wanted === null || samples.length === 0) return;
      const peak = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
      came = { frames: came.frames + 1, peak: Math.max(came.peak, peak) };
      wanted.frames += 1;
      wanted.peak = Math.max(wanted.peak, peak);
      if (options.isHeld(at)) wanted.held += 1;
      else options.send({ t: "mic-pcm", tab: wanted.tab, pcm: encodeVoiceSamples(samples) });
    };
    let recorder: Recorder | null = null;
    let isPlugged = true;
    options.recorder(within).then(
      (made) => {
        if (!isPlugged) return made.end();
        recorder = made;
        made.onPiece = onPiece;
        source.connect(made.node);
        // It only runs while connected to an output, and writes nothing to it.
        made.node.connect(within.destination);
      },
      // As any other that gives nothing: it is set up anew.
      () => undefined,
    );
    unplug = () => {
      isPlugged = false;
      if (recorder !== null) {
        recorder.onPiece = null;
        recorder.node.disconnect();
        recorder.end();
      }
      source.disconnect();
    };
  };

  const isLate = ({ isTold, since }: Wanted) => !isTold && Date.now() - since > LATE_MS;
  const ask = async (isFresh: boolean) => {
    if (isAsking()) return;
    const mine = (question = { since: Date.now() });
    release();
    let given: MediaStream | null = null;
    let isRefused = false;
    try {
      given = await options.getUserMedia({ audio: { ...MIC_CONSTRAINTS } });
    } catch (error) {
      // Not allowed, or there is none.
      isRefused = (error as Error | null)?.name === "NotAllowedError";
    }
    // Another was asked since: the first yes is taken.
    if (question !== mine && (given === null || stream !== null)) return stopTracks(given);
    question = null;
    if (wanted === null) return stopTracks(given);
    const { tab, isTold } = wanted;
    if (isLate(wanted)) {
      stopTracks(given);
      given = null;
    }
    if (given !== null) {
      stream = given;
      options.recording(true);
      record(given, isFresh);
      wanted.isTold = true;
      if (!isTold) options.send({ t: "mic-state", tab, ok: true });
    } else if (!isTold || isRefused) {
      end();
      options.send({ t: "mic-state", tab, ok: false });
      // Taken away in the middle: the page may show it as on, and nobody is asked over and over.
      say(isTold);
    }
  };

  /** Set up anew: in a fresh context first, and with another answer of the device after that. */
  const renew = (isDeaf: boolean) => {
    if (wanted === null || isAsking() || tries >= STALLED_LOOKS.length) return;
    // What plays goes on: it is not the context that is dead, though a headset may give nothing for a while.
    // Where neither another start in it nor another answer of the device helped, it may be the context after all.
    const isAlive = isRunning && context?.state === "running" && tries < 2;
    const isFresh = !(isAlive && options.isPlaying());
    tries += 1;
    wanted.renewed += 1;
    stalled = 0;
    if (isDeaf || tries % 2 === 0 || stream === null) void ask(isFresh);
    else record(stream, isFresh);
  };

  function look() {
    if (wanted === null) return;
    watch();
    const now = context?.currentTime ?? 0;
    isRunning = now !== clock;
    clock = now;
    const { frames, peak } = came;
    came = { frames: 0, peak: 0 };
    if (options.isHidden()) return;
    const track = stream?.getAudioTracks()[0];
    const isCut = track?.readyState === "ended" || track?.muted === true;
    stalled = frames === 0 ? stalled + 1 : 0;
    // As after a call: it may go on by itself, once it is told to.
    if (stalled === 1 && context?.state !== "running")
      void context?.resume().catch(() => undefined);
    const isHeard = peak > SILENT_PEAK;
    hasSound ||= isHeard;
    // Who has been heard may well say nothing for a while.
    if (isHeard || (hasSound && stalled === 0 && !isCut)) {
      if (isHeard) tries = 0;
      silent = 0;
      return say(false);
    }
    silent += 1;
    if (silent === SILENT_LOOKS) {
      say(true);
      report(wanted, true);
    }
    const most = isCut ? CUT_LOOKS : (STALLED_LOOKS[tries] ?? Infinity);
    if (stalled >= most) renew(isCut);
    else if (stalled === 0 && (silent === SILENT_LOOKS || (isCut && silent === CUT_LOOKS)))
      renew(true);
  }

  const report = ({ tab, since, frames, held, peak, renewed }: Wanted, isOn: boolean) => {
    const report: MicReport = {
      seconds: Math.round((Date.now() - since) / 1000),
      ...{ isOn, frames, held, renewed },
      level: peak <= SILENT_PEAK ? "silent" : peak < LOUD_PEAK ? "quiet" : "loud",
      context: context?.state ?? "none",
      rate: context?.sampleRate ?? 0,
      route: options.route(),
      breaks: options.breaks(),
      ...((loopback) => loopback && { loopback })(options.loopback()),
    };
    // With a frame that is short and silent: an older gateway passes that on, and nothing is heard of it.
    options.send({ t: "mic-pcm", tab, pcm: encodeVoiceSamples(new Float32Array(240)), report });
  };

  function end() {
    say(false);
    if (wanted === null) return;
    if (wanted.isTold) report(wanted, false);
    wanted = null;
    if (timer !== null) clearTimeout(timer);
    release();
    context = null;
    options.recording(false);
  }

  return {
    set(tab, on) {
      if (!on) {
        if (wanted === null || wanted.tab === tab) end();
        return;
      }
      if (wanted?.tab === tab && !isLate(wanted)) {
        if (wanted.isTold) options.send({ t: "mic-state", tab, ok: true });
        return;
      }
      end();
      wanted = { tab, isTold: false, since: Date.now(), frames: 0, held: 0, peak: 0, renewed: 0 };
      came = { frames: 0, peak: 0 };
      stalled = silent = tries = 0;
      hasSound = false;
      if (isAsking()) timer = setTimeout(() => void ask(false), FORGOTTEN_MS);
      else void ask(false);
    },
    end,
    isOn: () => wanted !== null,
    touched(isDead) {
      if (!wanted?.isTold || (!isDead && stalled < STALLED_LOOKS[0]!)) return;
      tries = 0;
      renew(false);
    },
    seen() {
      if (!wanted?.isTold) return;
      came = { frames: 0, peak: 0 };
      stalled = silent = tries = 0;
      // What it gives now may be another thing than before.
      hasSound = false;
      watch();
    },
  };
}
