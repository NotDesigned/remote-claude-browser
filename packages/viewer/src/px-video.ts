/** WebCodecs decoder for the pixel view's H.264 stream. */
import type { Down } from "@mirror/protocol";

type VideoConfigMessage = Extract<Down, { t: "vid-cfg" }>;
type VideoFrameMessage = Extract<Down, { t: "vid" }>;

const KEY_REQUEST_INTERVAL_MS = 1_000;
const MAX_DECODE_QUEUE = 8;
const MAX_FAILURES = 3;
const FAILURE_WINDOW_MS = 10_000;
/** High profile at the level of a 4K stream, the most this view asks a browser to decode. */
const PROBE_CODEC = "avc1.640033";

/**
 * One frame of 16x16 pixels with a colour for each (4:4:4), as the gateway's encoder makes it. Few
 * decoders take that profile, and a browser's word for it is no proof, so this is tried.
 */
const FULL_COLOUR_CODEC = "avc1.f4000a";
const FULL_COLOUR_DESCRIPTION = "AfQACv/hABpn9AAKkZaewFqAgICgAAADACAAAAMAUeJE1AEABmjvArGSGf/4+AA=";
const FULL_COLOUR_FRAME = "AAAAIGWIhA3/6P/CRM4ClP/+w+Bfi//ntFX/QgduBn9r//s1";

let supported = false;
let disabled = false;
let fullColour = false;

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

async function probe(): Promise<void> {
  supported = (await VideoDecoder.isConfigSupported({ codec: PROBE_CODEC })).supported === true;
  if (!supported) return;
  const decoder = new VideoDecoder({
    output(frame) {
      frame.close();
      fullColour = true;
    },
    error: () => {},
  });
  const description = bytesOf(FULL_COLOUR_DESCRIPTION);
  decoder.configure({ codec: FULL_COLOUR_CODEC, description });
  const data = bytesOf(FULL_COLOUR_FRAME);
  decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: 0, data }));
  await decoder.flush();
  decoder.close();
}
// A browser without WebCodecs keeps JPEG frames.
if ("VideoDecoder" in globalThis) void probe().catch(() => {});

/** The fields a `mode` request carries; without `video` the gateway's choice stays in place. */
export function videoOption(): { video?: boolean; fullColour?: boolean } {
  if (disabled) return { video: false };
  return supported ? { video: true, ...(fullColour ? { fullColour } : {}) } : {};
}

export interface VideoStreamOptions {
  onFrame(frame: VideoFrame, w: number, h: number): void;
  requestKeyframe(): void;
  /** What was asked for is not decoded here after all: `videoOption` says what is. */
  onUnusable(): void;
  now?: () => number;
  createDecoder?: (init: VideoDecoderInit) => VideoDecoder;
  createChunk?: (init: EncodedVideoChunkInit) => EncodedVideoChunk;
}

export interface VideoStream {
  configure(message: VideoConfigMessage): void;
  decode(message: VideoFrameMessage): void;
  /** No stream is running, or none can be decoded from here without a keyframe. */
  needKeyframe(): void;
  /** Calls back once every frame given so far has come out, which is now when none is inside. */
  afterFrames(callback: () => void): void;
  close(): void;
}

export function createVideoStream(options: VideoStreamOptions): VideoStream {
  const now = options.now ?? Date.now;
  const createDecoder = options.createDecoder ?? ((init) => new VideoDecoder(init));
  const createChunk = options.createChunk ?? ((init) => new EncodedVideoChunk(init));
  let decoder: VideoDecoder | null = null;
  let waitingForKey = true;
  let nextSeq: number | null = null;
  let lastKeyRequestAt = Number.NEGATIVE_INFINITY;
  let timestamp = 0;
  let size = { w: 1, h: 1 };
  /** The stream has a colour for each pixel. */
  let colourful = false;
  let failures: number[] = [];
  let closed = false;
  /** The newest frame that went in and came out, by timestamp, and what waits for one to come out. */
  let given = 0;
  let out = 0;
  const waiting: { frame: number; callback: () => void }[] = [];
  const cameOut = (frame: number) => {
    out = frame;
    while (waiting.length > 0 && waiting[0]!.frame <= out) waiting.shift()!.callback();
  };

  const closeDecoder = () => {
    if (decoder !== null && decoder.state !== "closed") decoder.close();
    decoder = null;
    cameOut(given);
  };
  const needKeyframe = () => {
    waitingForKey = true;
    if (now() - lastKeyRequestAt < KEY_REQUEST_INTERVAL_MS) return;
    lastKeyRequestAt = now();
    options.requestKeyframe();
  };
  const fail = () => {
    closeDecoder();
    if (closed) return;
    if (colourful && fullColour) {
      fullColour = false;
      options.onUnusable();
      return;
    }
    const at = now();
    failures = [...failures.filter((time) => at - time < FAILURE_WINDOW_MS), at];
    if (failures.length >= MAX_FAILURES) {
      disabled = true;
      options.onUnusable();
    } else needKeyframe();
  };

  return {
    configure(message) {
      closeDecoder();
      waitingForKey = true;
      nextSeq = null;
      colourful = message.codec.startsWith("avc1.f4");
      try {
        decoder = createDecoder({
          output(frame) {
            const { timestamp } = frame;
            if (closed) frame.close();
            else options.onFrame(frame, size.w, size.h);
            cameOut(timestamp);
          },
          error: fail,
        });
        decoder.configure({
          codec: message.codec,
          description: bytesOf(message.description),
          optimizeForLatency: true,
        });
      } catch {
        fail();
      }
    },
    decode(message) {
      if (decoder === null || decoder.state !== "configured") return needKeyframe();
      if (nextSeq !== null && message.seq !== nextSeq) needKeyframe();
      nextSeq = message.seq + 1;
      if (waitingForKey && !message.key) return needKeyframe();
      // A decoder this far behind will not catch up frame by frame.
      if (decoder.decodeQueueSize > MAX_DECODE_QUEUE && !message.key) return needKeyframe();
      waitingForKey = false;
      size = { w: message.w, h: message.h };
      try {
        timestamp += 33_333;
        given = timestamp;
        decoder.decode(
          createChunk({
            type: message.key ? "key" : "delta",
            timestamp,
            data: message.data,
          }),
        );
      } catch {
        fail();
      }
    },
    needKeyframe,
    afterFrames(callback) {
      if (closed || out >= given) callback();
      else waiting.push({ frame: given, callback });
    },
    close() {
      closed = true;
      closeDecoder();
    },
  };
}
