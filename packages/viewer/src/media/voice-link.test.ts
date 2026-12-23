// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeVoiceSamples } from "@mirror/protocol";
import { MIC_CONSTRAINTS, createVoiceLink, type VoiceEnv } from "./voice";

/** Web Audio, WebRTC and the document, reduced to the edges the voice link wires up. */
class FakeNode {
  readonly targets = new Set<FakeNode>();
  constructor(
    readonly context: FakeContext,
    readonly kind: string,
  ) {}
  connect(target: FakeNode) {
    this.targets.add(target);
    return target;
  }
  disconnect(target?: FakeNode) {
    if (target === undefined) this.targets.clear();
    else this.targets.delete(target);
  }
}

class FakeTrack {
  constructor(readonly id: string) {}
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

class FakeStream {
  constructor(private readonly tracks: FakeTrack[]) {}
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

class FakeProcessor extends FakeNode {
  onaudioprocess: ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null =
    null;
}

class FakeContext {
  state = "running";
  currentTime = 0;
  sampleRate = 24_000;
  readonly destination = new FakeNode(this, "speaker");
  readonly nodes: FakeNode[] = [];
  processor: FakeProcessor | null = null;
  outbound: (FakeNode & { stream: FakeStream }) | null = null;
  private add<T extends FakeNode>(node: T): T {
    this.nodes.push(node);
    return node;
  }
  createGain() {
    return this.add(new FakeNode(this, "gain"));
  }
  createMediaStreamDestination() {
    const node = Object.assign(new FakeNode(this, "stream-out"), {
      stream: new FakeStream([new FakeTrack("outbound")]),
    });
    this.outbound = node;
    return this.add(node);
  }
  createMediaStreamSource() {
    return this.add(new FakeNode(this, "mic"));
  }
  createScriptProcessor() {
    this.processor = this.add(new FakeProcessor(this, "processor"));
    return this.processor;
  }
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, copyToChannel() {} };
  }
  createBufferSource() {
    return Object.assign(this.add(new FakeNode(this, "sound")), {
      buffer: null,
      start() {},
      stop() {},
    });
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

/** Whether `node` reaches `target` by its connections. */
function reaches(node: FakeNode, target: FakeNode, seen = new Set<FakeNode>()): boolean {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  for (const next of node.targets) if (reaches(next, target, seen)) return true;
  return false;
}

class FakePeer {
  static all: FakePeer[] = [];
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  ontrack: ((event: { track: FakeTrack }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  iceConnectionState = "new";
  sent: FakeTrack[] = [];
  closed = false;
  constructor() {
    FakePeer.all.push(this);
  }
  addTrack(track: FakeTrack) {
    this.sent.push(track);
  }
  createOffer = async () => ({ type: "offer", sdp: "o" });
  createAnswer = async () => ({ type: "answer", sdp: "a" });
  setLocalDescription = async () => {};
  setRemoteDescription = async () => {};
  addIceCandidate = async () => {};
  close() {
    this.closed = true;
  }
  ice(state: string) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
}

class FakeAudioElement {
  autoplay = false;
  hidden = false;
  srcObject: FakeStream | null = null;
  attributes = new Map<string, string>();
  parent: FakeBody | null = null;
  plays = 0;
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  play() {
    this.plays += 1;
    return Promise.resolve();
  }
  remove() {
    this.parent?.children.delete(this);
    this.parent = null;
  }
}

class FakeBody {
  children = new Set<FakeAudioElement>();
  append(element: FakeAudioElement) {
    element.parent = this;
    this.children.add(element);
  }
}

interface Harness {
  env: VoiceEnv;
  context: () => FakeContext;
  body: FakeBody;
  constraints: MediaStreamConstraints[];
  micTrack: FakeTrack;
  session: { type: string };
}

function harness(options: { webrtc?: boolean } = {}): Harness {
  let context: FakeContext | null = null;
  const body = new FakeBody();
  const constraints: MediaStreamConstraints[] = [];
  const micTrack = new FakeTrack("mic");
  const session = { type: "auto" };
  const env = {
    createContext: () => (context = new FakeContext()),
    getUserMedia: async (given: MediaStreamConstraints) => {
      constraints.push(given);
      return new FakeStream([micTrack]);
    },
    createPeer: options.webrtc === false ? null : () => new FakePeer(),
    createStream: (tracks: FakeTrack[]) => new FakeStream(tracks),
    document: { body, createElement: () => new FakeAudioElement() },
    audioSession: session,
  } as unknown as VoiceEnv;
  return { env, context: () => context!, body, constraints, micTrack, session };
}

const flush = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

/** The loopback's two ends: the one that sends this page's sound and the one that receives it. */
async function connectLoopback(): Promise<FakeTrack> {
  await flush();
  const [sender, receiver] = FakePeer.all.slice(-2);
  const received = new FakeTrack("received");
  receiver!.ontrack?.({ track: received });
  receiver!.ice("connected");
  expect(sender!.sent.map((track) => track.id)).toEqual(["outbound"]);
  return received;
}

function micFrames(context: FakeContext, value: number) {
  context.processor!.onaudioprocess?.({
    inputBuffer: { getChannelData: () => new Float32Array(2048).fill(value) },
  });
}

describe("voice link echo path", () => {
  beforeEach(() => {
    FakePeer.all = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for the microphone with the browser's echo cancellation and voice processing on", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    const sent: unknown[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent).toContainEqual({ t: "mic-state", tab: "t1", ok: true }));
    expect(h.constraints).toEqual([{ audio: MIC_CONSTRAINTS }]);
    const audio = h.constraints[0]!.audio as MediaTrackConstraints;
    expect(audio.echoCancellation).toBe(true);
    expect(audio.noiseSuppression).toBe(true);
    expect(audio.autoGainControl).toBe(true);
    // Nothing that makes a browser skip its voice processing (raw stereo, fixed rates, devices).
    expect(Object.keys(audio).sort()).toEqual([
      "autoGainControl",
      "echoCancellation",
      "noiseSuppression",
    ]);
    expect(h.session.type).toBe("play-and-record");
    link.setMic("t1", false);
    expect(h.session.type).toBe("auto");
    expect(h.micTrack.stopped).toBe(true);
    link.dispose();
  });

  const tone = (samples: number) => encodeVoiceSamples(new Float32Array(samples).fill(0.5));
  const lastSound = (context: FakeContext) =>
    context.nodes.filter((node) => node.kind === "sound").at(-1)!;

  it("plays Claude through a WebRTC track on an <audio> element in this document, never straight to the speaker", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    link.unlock();
    // Nothing to play yet, so no connection either: most visits never use voice.
    expect(FakePeer.all).toHaveLength(0);
    link.play(tone(480));
    const context = h.context();
    // Until the WebRTC path is up, the first sound goes straight out.
    expect(reaches(lastSound(context), context.destination)).toBe(true);
    const received = await connectLoopback();
    expect(link.route()).toBe("webrtc");
    const [element] = [...h.body.children];
    expect(element).toBeDefined();
    expect(element!.srcObject!.getAudioTracks()).toEqual([received]);
    expect(element!.autoplay).toBe(true);
    expect(element!.attributes.has("playsinline")).toBe(true);
    expect(element!.plays).toBeGreaterThan(0);

    link.play(tone(480));
    expect(reaches(lastSound(context), context.outbound!)).toBe(true);
    expect(reaches(lastSound(context), context.destination)).toBe(false);
    link.dispose();
    expect(h.body.children.size).toBe(0);
    expect(FakePeer.all.every((peer) => peer.closed)).toBe(true);
  });

  it("records in the same context it plays in, and does not hold the microphone while WebRTC plays", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    // Opening the microphone makes the WebRTC path ready before Claude speaks.
    await connectLoopback();
    const context = h.context();
    expect(context.processor!.context).toBe(context);
    link.play(tone(24_000));
    micFrames(context, 0.1);
    // Barge-in keeps working: the echo canceller knows this sound, so the person can talk over it.
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.dispose();
  });

  it("holds the microphone while sound plays before the WebRTC path is up", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    expect(link.route()).toBe("pending");
    const context = h.context();
    link.play(tone(24_000));
    micFrames(context, 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    link.dispose();
  });

  it("without WebRTC, plays through Web Audio and holds the microphone while it plays", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    expect(link.route()).toBe("direct");
    const context = h.context();
    link.play(tone(24_000));
    expect(reaches(lastSound(context), context.destination)).toBe(true);
    micFrames(context, 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    context.currentTime = 2;
    micFrames(context, 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.dispose();
  });

  it("without WebRTC, holds the microphone until all of a late burst has played", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    const context = h.context();
    // 1.7 s of sound that arrive at once.
    for (let frame = 0; frame < 20; frame++) link.play(tone(2048));
    context.currentTime = 1.5;
    micFrames(context, 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    context.currentTime = 2.5;
    micFrames(context, 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.dispose();
  });

  it("falls back to Web Audio when the loopback does not connect, and retries once the microphone is on", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.play(tone(480));
    await flush();
    expect(link.route()).toBe("pending");
    vi.advanceTimersByTime(5_000);
    expect(link.route()).toBe("direct");
    expect(FakePeer.all.every((peer) => peer.closed)).toBe(true);
    const context = h.context();
    const output = context.nodes.find((node) => node.kind === "gain")!;
    expect(output.targets.has(context.destination)).toBe(true);
    // More sound does not try again on every frame.
    link.play(tone(480));
    expect(FakePeer.all).toHaveLength(2);

    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    expect(FakePeer.all).toHaveLength(4);
    await connectLoopback();
    expect(link.route()).toBe("webrtc");
    expect(output.targets.has(context.destination)).toBe(false);
    expect(h.body.children.size).toBe(1);
    link.dispose();
  });

  it("goes back to Web Audio when an established loopback fails", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    link.play(tone(480));
    await connectLoopback();
    FakePeer.all[1]!.ice("failed");
    expect(link.route()).toBe("direct");
    expect(h.body.children.size).toBe(0);
    const context = h.context();
    link.play(tone(480));
    expect(reaches(lastSound(context), context.destination)).toBe(true);
    link.dispose();
  });

  it("closes the WebRTC path with the connection and makes it again for the next sound", async () => {
    const h = harness();
    const link = createVoiceLink(h.env);
    link.setSender(() => undefined);
    link.play(tone(480));
    await connectLoopback();
    link.setSender(null);
    expect(FakePeer.all.every((peer) => peer.closed)).toBe(true);
    expect(h.body.children.size).toBe(0);
    expect(link.route()).toBe("pending");
    link.setSender(() => undefined);
    link.play(tone(480));
    await connectLoopback();
    expect(FakePeer.all).toHaveLength(4);
    expect(link.route()).toBe("webrtc");
    link.dispose();
  });
});
