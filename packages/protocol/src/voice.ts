/** Voice travels as mono 16-bit little-endian samples in base64, at one rate in both directions. */
export const VOICE_SAMPLE_RATE = 24_000;
const MAX_SAMPLE = 32_767;

/** The connection that a workbench makes to itself for the page's sound: its ICE state, and each end's addresses. */
export interface LoopbackState {
  ice: string;
  sender: number;
  receiver: number;
}

/** How a capture of the device's microphone went, for the gateway's log: nothing of what was said. */
export interface MicReport {
  /** It goes on, and has given nothing but silence for a while. */
  isOn: boolean;
  seconds: number;
  frames: number;
  /** Of those, not sent, as the page's own sound was likely in them. */
  held: number;
  level: "silent" | "quiet" | "loud";
  /** The audio context's state and rate at its end, and how the page's sound was played. */
  context: string;
  rate: number;
  route: string;
  /** Where the sound is not played over WebRTC, how far the last attempt came. */
  loopback?: LoopbackState;
  /** How often the page's sound has broken off here since it began to play, as it came late. */
  breaks?: number;
  /** How often it was set up anew, as nothing came. */
  renewed: number;
}

export function encodeVoiceSamples(samples: Float32Array): string {
  let binary = "";
  for (const sample of samples) {
    const value = Math.round(Math.max(-1, Math.min(1, sample)) * MAX_SAMPLE) & 0xffff;
    binary += String.fromCharCode(value & 0xff, value >> 8);
  }
  return btoa(binary);
}

export function decodeVoiceSamples(encoded: string): Float32Array<ArrayBuffer> {
  const binary = atob(encoded);
  const samples = new Float32Array(binary.length >> 1);
  for (let index = 0; index < samples.length; index++) {
    const value = binary.charCodeAt(index * 2) | (binary.charCodeAt(index * 2 + 1) << 8);
    samples[index] = (value >= 0x8000 ? value - 0x10000 : value) / MAX_SAMPLE;
  }
  return samples;
}

/** Below this a frame is a pause, which nobody misses while the sound is late. */
export const PAUSE_PEAK = 0.01;

/** What the queue uses of a Web Audio source node. */
export interface VoiceSound {
  start(at: number): void;
  stop(): void;
}

export interface VoiceQueue {
  /** When the last frame ends, on the clock `add` is given. */
  endsAt(): number;
  /** How often the sound has broken off in the middle, as the next frame was late. */
  breaks(): number;
  /** Plays a frame after those before it; `make` is called unless it is left out. */
  add(now: number, samples: Float32Array, make: () => VoiceSound): void;
}

/**
 * Plays frames one after another and never two at once, on both ends of the voice. After a stall
 * they arrive in a burst and are played late, in full; the pauses among them are left out until
 * the sound is back at its pace. Later than `maxLagS`, the oldest quarter of that is given up.
 *
 * `leadS` is how far ahead sound starts, to ride out uneven arrival. Where that was not enough, and the sound
 * broke off in the middle, it starts further ahead by what was missing, up to a quarter of `maxLagS`; after each
 * pause a little less again.
 */
export function createVoiceQueue(leadS: number, maxLagS: number): VoiceQueue {
  interface Frame {
    make: () => VoiceSound;
    lengthS: number;
  }
  let waiting: (Frame & { sound: VoiceSound; at: number })[] = [];
  let endsAt = 0;
  let lead = leadS;
  let breaks = 0;
  /** The last frame was sound: what comes after its end is late, and no new sentence. */
  let isSpeaking = false;
  const append = ({ make, lengthS }: Frame) => {
    const sound = make();
    sound.start(endsAt);
    waiting.push({ make, lengthS, sound, at: endsAt });
    endsAt += lengthS;
  };
  return {
    endsAt: () => endsAt,
    breaks: () => breaks,
    add(now, samples, make) {
      waiting = waiting.filter(({ at }) => at > now);
      const late = endsAt - now;
      const isPause = samples.every((sample) => Math.abs(sample) < PAUSE_PEAK);
      const brokeOff = isSpeaking;
      isSpeaking = !isPause;
      if (late > 2 * lead && isPause) return;
      if (late > maxLagS && waiting.length > 0) {
        const stopped = waiting;
        const from = endsAt - maxLagS * 0.75;
        waiting = [];
        endsAt = stopped[0]!.at;
        for (const { sound } of stopped) sound.stop();
        for (const frame of stopped) if (frame.at >= from) append(frame);
      }
      if (endsAt <= now) {
        const missing = now - endsAt;
        if (brokeOff && missing < maxLagS) breaks += 1;
        lead =
          brokeOff && missing < maxLagS
            ? Math.max(lead, Math.min(lead + missing, maxLagS / 4))
            : Math.max(leadS, lead * 0.9);
        endsAt = now + lead;
      }
      append({ make, lengthS: samples.length / VOICE_SAMPLE_RATE });
    },
  };
}
