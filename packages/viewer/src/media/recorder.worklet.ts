/**
 * Hands the microphone's sound to the page in pieces that wait for it: this runs on the browser's own thread
 * for sound, which a busy page does not hold up. A ScriptProcessor has two buffers that are written over
 * meanwhile, so that Claude missed one piece of what was said and heard the next one twice.
 */
const PIECE_SAMPLES = 2048;

// Of the worklet's own scope, which TypeScript's DOM does not have.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare const currentTime: number;
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

class Recorder extends AudioWorkletProcessor {
  private piece = new Float32Array(PIECE_SAMPLES);
  private filled = 0;
  private isOver = false;

  constructor() {
    super();
    // Told once, as it is no longer listened to: one that goes on asks for time as long as its context lives.
    this.port.onmessage = () => (this.isOver = true);
  }

  process([input]: Float32Array[][]): boolean {
    // Without a channel nothing is connected, or it has stopped.
    let samples = input?.[0] ?? new Float32Array();
    while (samples.length > 0) {
      const part = samples.subarray(0, PIECE_SAMPLES - this.filled);
      this.piece.set(part, this.filled);
      this.filled += part.length;
      samples = samples.subarray(part.length);
      if (this.filled < PIECE_SAMPLES) break;
      this.port.postMessage({ samples: this.piece, at: currentTime }, [this.piece.buffer]);
      this.piece = new Float32Array(PIECE_SAMPLES);
      this.filled = 0;
    }
    return !this.isOver;
  }
}

registerProcessor("recorder", Recorder);
