// Sound that says how often it is heard. Each mark is its own short burst of noise, unlike every
// other, so a recording shows which marks are in it, how many times, when and in which order.
// voice-echo-smoke.mts makes and records them in its pages, and looks for them in Node.
import { VOICE_SAMPLE_RATE, encodeVoiceSamples } from "../../packages/protocol/src/index";

/** 40 ms: a syllable's worth. */
const MARK_SAMPLES = 960;
/** A recording is searched at a third of the rate: the marks hold nothing above 3 kHz. */
const STEP = 3;
/** One mark correlates with another, or with itself shifted, at less than half of this. */
const HEARD_LEVEL = 0.35;

interface HeardMark {
  id: number;
  /** Seconds into the recording. */
  at: number;
  /** 1 is one copy at the level it was made with; two copies at the same moment make 2. */
  level: number;
}

const made = new Map<number, Float32Array>();

/** Noise below 3 kHz with a mean square that is the same for every mark. */
export function mark(id: number): Float32Array {
  const known = made.get(id);
  if (known !== undefined) return known;
  let seed = (id + 1) * 0x9e3779b1;
  const random = () => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d);
    seed = Math.imul(seed ^ (seed >>> 12), 0x297a2d39);
    seed ^= seed >>> 15;
    return (seed >>> 0) / 2 ** 31 - 1;
  };
  const noise = Float32Array.from({ length: MARK_SAMPLES + 32 }, random);
  const samples = new Float32Array(MARK_SAMPLES);
  for (let index = 0; index < MARK_SAMPLES; index++) {
    let sum = 0;
    for (let tap = -16; tap <= 16; tap++) {
      const x = (tap * Math.PI) / 4.5;
      const low = tap === 0 ? 1 : Math.sin(x) / x;
      sum += noise[index + tap + 16]! * low * (0.5 + 0.5 * Math.cos((tap * Math.PI) / 17));
    }
    samples[index] = sum * Math.sin((Math.PI * index) / MARK_SAMPLES);
  }
  const power = Math.sqrt(samples.reduce((sum, sample) => sum + sample ** 2, 0) / MARK_SAMPLES);
  for (let index = 0; index < MARK_SAMPLES; index++) samples[index]! *= 0.05 / power;
  made.set(id, samples);
  return samples;
}

/** Marks 0, 1, 2… one every `everyS` seconds, with silence between them. */
export function marks(count: number, everyS: number): Float32Array<ArrayBuffer> {
  const every = Math.round(everyS * VOICE_SAMPLE_RATE);
  const samples = new Float32Array(count * every);
  for (let id = 0; id < count; id++) samples.set(mark(id), id * every);
  return samples;
}

const thin = (samples: Float32Array) => {
  const thinned = new Float32Array(Math.floor(samples.length / STEP));
  for (let index = 0; index < thinned.length; index++) thinned[index] = samples[index * STEP]!;
  return thinned;
};

/**
 * Every copy of marks 0 to `count` - 1 in the recording, in the order they are heard. Copies are
 * taken out one at a time, the loudest first: what is left shows the quieter ones.
 */
function hear(recording: Float32Array, count: number): HeardMark[] {
  const left = thin(recording);
  const heard: HeardMark[] = [];
  const known = Array.from({ length: count }, (_, id) => {
    const wanted = thin(mark(id));
    const energy = wanted.reduce((sum, sample) => sum + sample ** 2, 0);
    return {
      id,
      wanted,
      energy,
      levels: new Float32Array(Math.max(0, left.length - wanted.length)),
    };
  });
  const measure = (from: number, to: number) => {
    for (const { wanted, energy, levels } of known)
      for (let at = Math.max(0, from); at < Math.min(levels.length, to); at++) {
        let dot = 0;
        for (let index = 0; index < wanted.length; index++)
          dot += left[at + index]! * wanted[index]!;
        levels[at] = dot / energy;
      }
  };
  measure(0, left.length);
  while (heard.length < count * 12) {
    let level = 0;
    let best = 0;
    let loudest = known[0]!;
    for (const one of known)
      for (let at = 0; at < one.levels.length; at++)
        if (one.levels[at]! > level) [level, best, loudest] = [one.levels[at]!, at, one];
    if (level < HEARD_LEVEL) break;
    const at = (best * STEP) / VOICE_SAMPLE_RATE;
    // What is left of a copy that fell between two samples is no copy.
    const rest = heard.some(
      (one) => one.id === loudest.id && Math.abs(one.at - at) < 0.0003 && level < one.level / 2,
    );
    heard.push({ id: rest ? -1 : loudest.id, at, level });
    const { wanted } = loudest;
    for (let index = 0; index < wanted.length; index++)
      left[best + index]! -= level * wanted[index]!;
    measure(best - wanted.length, best + wanted.length);
  }
  return heard.filter((one) => one.id >= 0).sort((a, b) => a.at - b.at);
}

/** Two entries of a mark this close are one copy, stretched by a buffer or parted by a gap. */
const ONE_COPY_S = 0.045;

/** The sound in frames of the size the agent sends, as they travel. */
export function frames(samples: Float32Array): string[] {
  const encoded: string[] = [];
  for (let at = 0; at < samples.length; at += 2048)
    encoded.push(encodeVoiceSamples(samples.subarray(at, at + 2048)));
  return encoded;
}

/** The marks in the order they are heard, one for each copy: a sound heard twice is there twice. */
export function heardOrder(recording: Float32Array, count: number): number[] {
  const copies: { id: number; at: number; level: number }[] = [];
  for (const { id, at, level } of hear(recording, count)) {
    // Two halves of one, parted by a break in the middle of it, are no more than one together.
    const same = copies.find(
      (copy) => copy.id === id && (at - copy.at < ONE_COPY_S || copy.level + level < 1.2),
    );
    if (same === undefined) copies.push({ id, at, level });
    else same.level += level;
  }
  // Copies a few milliseconds apart are one entry, as loud as all of them: that is twice. One copy
  // is at 1, or at about 0.8 with a stretched rest when it came over WebRTC.
  return copies.flatMap(({ id, level }) => (level > 1.35 ? [id, id] : [id]));
}

/**
 * How long the sound stands still in the middle, in ms: each time that a mark comes later after the one before it
 * than it was made (`everyS`), by more than a buffer's edge. Whole and in order it can still be in pieces.
 */
export function breaksIn(recording: Float32Array, count: number, everyS: number): number[] {
  const first = new Map<number, number>();
  for (const { id, at } of hear(recording, count)) if (!first.has(id)) first.set(id, at);
  const breaks: number[] = [];
  for (let id = 1; id < count; id++) {
    const [before, at] = [first.get(id - 1), first.get(id)];
    if (before === undefined || at === undefined) continue;
    const late = at - before - everyS;
    if (late > 0.03) breaks.push(Math.round(late * 1_000));
  }
  return breaks;
}

/** A WAV file of the samples, as an address an element can play. */
export function soundFile(samples: Float32Array): string {
  const file = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at: number, value: string) => {
    for (let index = 0; index < value.length; index++)
      file.setUint8(at + index, value.charCodeAt(index));
  };
  text(0, "RIFF");
  file.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  file.setUint32(16, 16, true);
  file.setUint16(20, 1, true);
  file.setUint16(22, 1, true);
  file.setUint32(24, VOICE_SAMPLE_RATE, true);
  file.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  file.setUint16(32, 2, true);
  file.setUint16(34, 16, true);
  text(36, "data");
  file.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => file.setInt16(44 + index * 2, sample * 32_767, true));
  return URL.createObjectURL(new Blob([file.buffer], { type: "audio/wav" }));
}

/** The same as recordTrack, and whole however busy the page is; only Chromium has what it takes. */
export function recordWhole(track: MediaStreamTrack): () => string {
  const context = recorderContext();
  const mono = context.createMediaStreamDestination();
  mono.channelCount = 1;
  context.createMediaStreamSource(new MediaStream([track])).connect(mono);
  const { MediaStreamTrackProcessor } = globalThis as unknown as {
    MediaStreamTrackProcessor: new (options: object) => { readable: ReadableStream<AudioData> };
  };
  const reader = new MediaStreamTrackProcessor({
    track: mono.stream.getAudioTracks()[0]!,
    maxBufferSize: 2_000,
  }).readable.getReader();
  const recorded: Float32Array[] = [];
  void (async () => {
    for (let next; !(next = await reader.read()).done;) {
      const samples = new Float32Array(next.value.numberOfFrames);
      next.value.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
      next.value.close();
      recorded.push(samples);
    }
  })();
  return () => {
    const samples = new Float32Array(recorded.reduce((sum, { length }) => sum + length, 0));
    let at = 0;
    for (const piece of recorded) {
      samples.set(piece, at);
      at += piece.length;
    }
    return encodeVoiceSamples(samples);
  };
}

/** A context of the test's own. Where a page may make no sound by itself it begins after the first press. */
function recorderContext(): AudioContext {
  const context = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
  const waking = setInterval(() => {
    if (context.state === "suspended") void context.resume();
    else clearInterval(waking);
  }, 100);
  return context;
}

/** Records what `track` carries until it is asked for it, as voice samples in base64. */
export function recordTrack(track: MediaStreamTrack): () => string {
  const context = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
  const processor = context.createScriptProcessor(4096, 1, 1);
  const recorded: Float32Array[] = [];
  processor.onaudioprocess = (event) => recorded.push(event.inputBuffer.getChannelData(0).slice());
  context.createMediaStreamSource(new MediaStream([track])).connect(processor);
  processor.connect(context.destination);
  return () => {
    void context.close();
    const samples = new Float32Array(recorded.reduce((sum, frame) => sum + frame.length, 0));
    let at = 0;
    for (const frame of recorded) {
      samples.set(frame, at);
      at += frame.length;
    }
    return encodeVoiceSamples(samples);
  };
}

/**
 * Records what this page plays from now on: what reaches a context's output, and what its media
 * elements play of a stream. Call it before the page connects anything.
 */
export function recordSpeaker(record = recordTrack): () => string {
  const context = recorderContext();
  const mixed = context.createMediaStreamDestination();
  const stop = record(mixed.stream.getAudioTracks()[0]!);
  const { connect, disconnect } = AudioNode.prototype;
  const outputs = new Map<BaseAudioContext, MediaStreamAudioDestinationNode>();
  AudioNode.prototype.connect = function (this: AudioNode, ...args: [AudioNode]) {
    const result = Reflect.apply(connect, this, args) as AudioNode;
    if (args[0] instanceof AudioDestinationNode) {
      let output = outputs.get(this.context);
      if (output === undefined) {
        output = (this.context as AudioContext).createMediaStreamDestination();
        outputs.set(this.context, output);
        Reflect.apply(connect, context.createMediaStreamSource(output.stream), [mixed]);
      }
      Reflect.apply(connect, this, [output]);
    }
    return result;
  } as typeof connect;
  AudioNode.prototype.disconnect = function (this: AudioNode, ...args: [AudioNode]) {
    const output = outputs.get(this.context);
    if (args[0] instanceof AudioDestinationNode && output !== undefined)
      Reflect.apply(disconnect, this, [output]);
    Reflect.apply(disconnect, this, args);
  } as typeof disconnect;
  const source = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject")!;
  Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
    ...source,
    set(this: HTMLMediaElement, stream: MediaStream) {
      source.set!.call(this, stream);
      const gain = context.createGain();
      const level = () => (gain.gain.value = this.paused || this.muted ? 0 : this.volume);
      for (const type of ["play", "pause", "volumechange"]) this.addEventListener(type, level);
      level();
      Reflect.apply(connect, context.createMediaStreamSource(stream), [gain]);
      Reflect.apply(connect, gain, [mixed]);
    },
  });
  return stop;
}
