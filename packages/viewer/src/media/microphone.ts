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
  type MicReport,
  type TabId,
  type Up,
} from "@mirror/protocol";

const CAPTURE_FRAME_SAMPLES = 2048;
/** How often it is looked at. */
const LOOK_MS = 500;
/** Without a frame for so many looks it is set up anew. */
const STALLED_LOOKS = 2;
/** Nothing but silence since it opened, for so many: once more from the start, and then it is said. */
const SILENT_LOOKS = 6;
const SAID_LOOKS = 12;
/** So often in a row, until sound comes, the person touches the page or comes back to it. */
const MAX_TRIES = 4;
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

export interface MicrophoneOptions {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  send(message: VoiceUp): void;
  /** The context to record in; `fresh`: not the one there was. */
  context(fresh: boolean): AudioContext;
  /** How the page's sound is played, for the report. */
  route(): string;
  /** What it hears now is likely the page's own sound. */
  isHeld(): boolean;
  /** The device is about to record, or no longer does. */
  recording(on: boolean): void;
  /** Nobody looks at the page: a computer's goes on in the background, a phone's may stand still. */
  isHidden(): boolean;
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
  let isAsking = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Since the last look, and for how many looks there was nothing. */
  let came = { frames: 0, peak: 0 };
  let stalled = 0;
  let silent = 0;
  let hasSound = false;
  let tries = 0;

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

  const record = (given: MediaStream, fresh: boolean) => {
    unplug?.();
    const within = (context = options.context(fresh));
    const source = within.createMediaStreamSource(given);
    const processor = within.createScriptProcessor(CAPTURE_FRAME_SAMPLES, 1, 1);
    const downsample = createDownsampler(within.sampleRate, VOICE_SAMPLE_RATE);
    processor.onaudioprocess = (event) => {
      const samples = downsample(event.inputBuffer.getChannelData(0));
      if (wanted === null || samples.length === 0) return;
      const peak = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
      came = { frames: came.frames + 1, peak: Math.max(came.peak, peak) };
      wanted.frames += 1;
      wanted.peak = Math.max(wanted.peak, peak);
      if (options.isHeld()) wanted.held += 1;
      else options.send({ t: "mic-pcm", tab: wanted.tab, pcm: encodeVoiceSamples(samples) });
    };
    source.connect(processor);
    // A processor only runs while connected to an output; it writes nothing to it.
    processor.connect(within.destination);
    unplug = () => {
      processor.onaudioprocess = null;
      processor.disconnect();
      source.disconnect();
    };
    watch();
  };

  const ask = async () => {
    if (isAsking) return;
    isAsking = true;
    release();
    let given: MediaStream | null = null;
    try {
      given = await options.getUserMedia({ audio: { ...MIC_CONSTRAINTS } });
    } catch {
      // Not allowed, or there is none.
    }
    isAsking = false;
    if (wanted === null) return stopTracks(given);
    const { tab, isTold, renewed } = wanted;
    if (given !== null) {
      stream = given;
      options.recording(true);
      record(given, renewed > 0);
      wanted.isTold = true;
      if (!isTold) options.send({ t: "mic-state", tab, ok: true });
    } else if (!isTold) {
      end();
      options.send({ t: "mic-state", tab, ok: false });
    }
  };

  /** Set up anew: in a fresh context first, and with another answer of the device after that. */
  const renew = (isDeaf: boolean) => {
    if (wanted === null || isAsking || tries >= MAX_TRIES) return;
    tries += 1;
    wanted.renewed += 1;
    stalled = 0;
    if (isDeaf || tries % 2 === 0 || stream === null) void ask();
    else record(stream, true);
  };

  function look() {
    if (wanted === null) return;
    watch();
    const { frames, peak } = came;
    came = { frames: 0, peak: 0 };
    if (isAsking || options.isHidden()) return;
    const track = stream?.getAudioTracks()[0];
    const isCut = track?.readyState === "ended" || track?.muted === true;
    stalled = frames === 0 ? stalled + 1 : 0;
    // As after a call: it may go on by itself, once it is told to.
    if (stalled === 1 && context?.state !== "running")
      void context?.resume().catch(() => undefined);
    if (peak > SILENT_PEAK) {
      if (silent >= SAID_LOOKS) options.onSilent(false);
      silent = tries = 0;
      hasSound = true;
      return;
    }
    // Who has been heard may well say nothing for a while.
    if (hasSound && stalled === 0 && !isCut) return void (silent = 0);
    silent += 1;
    if (silent === SAID_LOOKS) {
      options.onSilent(true);
      report(wanted, true);
    }
    if (stalled >= STALLED_LOOKS) renew(isCut);
    else if (silent === SILENT_LOOKS || (isCut && silent === STALLED_LOOKS)) renew(true);
  }

  const report = ({ tab, since, frames, held, peak, renewed }: Wanted, isOn: boolean) => {
    const report: MicReport = {
      seconds: Math.round((Date.now() - since) / 1000),
      ...{ isOn, frames, held, renewed },
      level: peak <= SILENT_PEAK ? "silent" : peak < LOUD_PEAK ? "quiet" : "loud",
      context: context?.state ?? "none",
      rate: context?.sampleRate ?? 0,
      route: options.route(),
    };
    // With a frame that is short and silent: an older gateway passes that on, and nothing is heard of it.
    options.send({ t: "mic-pcm", tab, pcm: encodeVoiceSamples(new Float32Array(240)), report });
  };

  function end() {
    if (wanted === null) return;
    if (wanted.isTold) report(wanted, false);
    wanted = null;
    if (timer !== null) clearTimeout(timer);
    release();
    context = null;
    if (silent >= SAID_LOOKS) options.onSilent(false);
    options.recording(false);
  }

  return {
    set(tab, on) {
      if (!on) {
        if (wanted?.tab === tab) end();
        return;
      }
      if (wanted?.tab === tab) {
        if (wanted.isTold) options.send({ t: "mic-state", tab, ok: true });
        return;
      }
      end();
      wanted = { tab, isTold: false, since: Date.now(), frames: 0, held: 0, peak: 0, renewed: 0 };
      came = { frames: 0, peak: 0 };
      stalled = silent = tries = 0;
      hasSound = false;
      void ask();
    },
    end,
    isOn: () => wanted !== null,
    touched(isDead) {
      if (!isDead && stalled < STALLED_LOOKS) return;
      tries = 0;
      renew(false);
    },
    seen() {
      if (wanted === null || isAsking) return;
      came = { frames: 0, peak: 0 };
      stalled = tries = 0;
      // What it gives now may be another thing than before.
      hasSound = false;
      watch();
    },
  };
}
