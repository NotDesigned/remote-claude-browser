// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeVoiceSamples, type MicReport } from "@mirror/protocol";
import { MIC_CONSTRAINTS } from "./microphone";
import { createVoiceLink, type VoiceEnv } from "./voice";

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
  muted = false;
  readyState = "live";
  stop() {
    this.stopped = true;
    this.readyState = "ended";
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

class FakeRecorder extends FakeNode {
  readonly node = this;
  onPiece: ((samples: Float32Array, at: number) => void) | null = null;
}

class FakeContext {
  state = "running";
  currentTime = 0;
  sampleRate = 24_000;
  readonly destination = new FakeNode(this, "speaker");
  readonly nodes: FakeNode[] = [];
  recorder: FakeRecorder | null = null;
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
  makeRecorder() {
    this.recorder = this.add(new FakeRecorder(this, "recorder"));
    return this.recorder;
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
  resumed = 0;
  resume() {
    this.resumed += 1;
    return this.state === "interrupted"
      ? Promise.reject(new Error("interrupted"))
      : Promise.resolve();
  }
  close() {
    this.state = "closed";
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
  /** The other end's, by when this one had its description: before, a browser refuses them. */
  readonly candidates: { taken: unknown[]; refused: unknown[] } = { taken: [], refused: [] };
  private isIntroduced = false;
  /** Holds the other end's description back, as a busy device does. */
  static slow: Promise<void> | null = null;
  setLocalDescription = async () => {
    this.onicecandidate?.({
      candidate: this.sent.length > 0 ? "of the sender" : "of the receiver",
    });
  };
  setRemoteDescription = async () => {
    await FakePeer.slow;
    this.isIntroduced = true;
  };
  addIceCandidate = async (candidate: unknown) => {
    this.candidates[this.isIntroduced ? "taken" : "refused"].push(candidate);
    if (!this.isIntroduced) throw new Error("no description yet");
  };
  close() {
    this.closed = true;
    this.iceConnectionState = "closed";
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
  /** The one that plays, and all there were. */
  context: () => FakeContext;
  contexts: FakeContext[];
  /** The same of those that record. */
  mic: () => FakeContext;
  mics: FakeContext[];
  document: { visibilityState: string };
  body: FakeBody;
  constraints: MediaStreamConstraints[];
  micTrack: FakeTrack;
  session: { type: string };
}

function harness(options: { webrtc?: boolean; safari?: boolean } = {}): Harness {
  const contexts: FakeContext[] = [];
  const mics: FakeContext[] = [];
  const body = new FakeBody();
  const constraints: MediaStreamConstraints[] = [];
  const micTrack = new FakeTrack("mic");
  const session = { type: "auto" };
  const document = {
    ...{ body, visibilityState: "visible" },
    createElement: () => new FakeAudioElement(),
  };
  const env = {
    createContext: () => contexts[contexts.push(new FakeContext()) - 1]!,
    createMicContext: () => mics[mics.push(new FakeContext()) - 1]!,
    fetchRecorder: vi.fn(),
    getUserMedia: async (given: MediaStreamConstraints) => {
      constraints.push(given);
      return new FakeStream([micTrack]);
    },
    createPeer: options.webrtc === false ? null : () => new FakePeer(),
    createStream: (tracks: FakeTrack[]) => new FakeStream(tracks),
    createRecorder: async (context: FakeContext) => context.makeRecorder(),
    document,
    audioSession: options.safari === false ? undefined : session,
  } as unknown as VoiceEnv;
  const context = () => contexts.at(-1)!;
  const mic = () => mics.at(-1)!;
  return { env, context, contexts, mic, mics, document, body, constraints, micTrack, session };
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

function micFrames(context: FakeContext, value: number, at = context.currentTime) {
  context.recorder!.onPiece?.(new Float32Array(2048).fill(value), at);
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
    const link = createVoiceLink(undefined, h.env);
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
    const link = createVoiceLink(undefined, h.env);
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

  it("records in a context of its own for each recording, and does not hold the microphone while WebRTC plays", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.unlock();
    // Before anybody speaks, so that the first recording does not wait for it.
    expect(h.env.fetchRecorder).toHaveBeenCalled();
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    // Opening the microphone makes the WebRTC path ready before Claude speaks.
    await connectLoopback();
    link.play(tone(24_000));
    micFrames(h.mic(), 0.1);
    // Barge-in keeps working: the echo canceller knows this sound, so the person can talk over it.
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.setMic("t1", false);
    expect(h.mics.map(({ state }) => state)).toEqual(["closed"]);
    link.setMic("t1", true);
    await flush();
    expect(h.mics.map(({ state }) => state)).toEqual(["closed", "running"]);
    // A worklet in the one that plays has Safari make all its sound on a thread that is not in time.
    const kinds = (contexts: FakeContext[]) =>
      new Set(contexts.flatMap(({ nodes }) => nodes.map(({ kind }) => kind)));
    expect(h.contexts.map(({ state }) => state)).toEqual(["running"]);
    expect(kinds(h.contexts)).toEqual(new Set(["gain", "stream-out", "sound"]));
    expect(kinds(h.mics)).toEqual(new Set(["mic", "recorder"]));
    link.dispose();
    expect(h.mic().state).toBe("closed");
  });

  it("holds what was heard as it played, by either clock, and nothing for one that stands still", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    const heard = () => sent.filter((message) => message.t === "mic-pcm").length;
    const [player, mic] = [h.context(), h.mic()];
    player.currentTime = 100;
    mic.currentTime = 3;
    link.play(tone(24_000));
    // It plays until 101.3, and rings on until 101.6.
    [player.currentTime, mic.currentTime] = [102, 5];
    micFrames(mic, 0.1, 4.5);
    expect(heard()).toBe(0);
    micFrames(mic, 0.1, 4.7);
    expect(heard()).toBe(1);
    link.play(tone(24_000));
    micFrames(mic, 0.1);
    expect(heard()).toBe(1);
    player.state = "interrupted";
    micFrames(mic, 0.1);
    expect(heard()).toBe(2);
    // Held again as soon as it goes on.
    vi.advanceTimersByTime(600);
    player.state = "running";
    micFrames(mic, 0.1);
    expect(heard()).toBe(2);
    link.play(tone(480));
    vi.advanceTimersByTime(1_000);
    micFrames(mic, 0.1);
    expect(heard()).toBe(3);
    link.dispose();
  });

  it("holds the microphone as soon as the sound goes on after its clock stood", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    const heard = () => sent.filter((message) => message.t === "mic-pcm").length;
    link.play(tone(48_000));
    // A headset changes its ways: nothing is heard for a moment.
    vi.advanceTimersByTime(600);
    micFrames(h.mic(), 0.1);
    expect(heard()).toBe(1);
    h.context().currentTime = 0.4;
    micFrames(h.mic(), 0.1);
    expect(heard()).toBe(1);
    link.dispose();
  });

  it("records where no context to play in can be made", async () => {
    const h = harness({ webrtc: false });
    h.env.createContext = () => {
      throw new Error("no more of them");
    };
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await flush();
    expect(sent).toEqual([{ t: "mic-state", tab: "t1", ok: true }]);
    micFrames(h.mic(), 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.dispose();
  });

  it("holds the microphone while sound plays before the WebRTC path is up", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    expect(link.route()).toBe("pending");
    link.play(tone(24_000));
    micFrames(h.mic(), 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    link.dispose();
  });

  it("without WebRTC, plays through Web Audio and holds the microphone while it plays", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    expect(link.route()).toBe("direct");
    const context = h.context();
    link.play(tone(24_000));
    expect(reaches(lastSound(context), context.destination)).toBe(true);
    micFrames(h.mic(), 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    context.currentTime = h.mic().currentTime = 2;
    // Recorded while it played, and read only now, as the page was busy.
    micFrames(h.mic(), 0.1, 0.9);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    micFrames(h.mic(), 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.dispose();
  });

  it("gives each end the other's addresses once it knows whose they are, however long that takes", async () => {
    const h = harness();
    let isTime!: () => void;
    FakePeer.slow = new Promise((resolve) => (isTime = resolve));
    try {
      const link = createVoiceLink(undefined, h.env);
      link.play(tone(480));
      await flush();
      isTime();
      await flush();
      const [sender, receiver] = FakePeer.all.slice(-2);
      expect(receiver!.candidates).toEqual({ taken: ["of the sender"], refused: [] });
      expect(sender!.candidates).toEqual({ taken: ["of the receiver"], refused: [] });
      link.dispose();
    } finally {
      FakePeer.slow = null;
    }
  });

  it("without WebRTC, does not hold the microphone for what nobody can hear, and says how WebRTC failed", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string; report?: MicReport }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some(({ t }) => t === "mic-state")).toBe(true));
    await flush();
    FakePeer.all.at(-1)!.ice("failed");
    expect(link.route()).toBe("direct");
    const context = h.context();
    const heard = () => sent.filter(({ t, report }) => t === "mic-pcm" && !report).length;
    link.play(encodeVoiceSamples(new Float32Array(24_000).fill(0.005)));
    context.currentTime = 0.5;
    micFrames(h.mic(), 0.1);
    expect(heard()).toBe(1);
    link.play(tone(24_000));
    context.currentTime = 1.5;
    micFrames(h.mic(), 0.1);
    expect(heard()).toBe(1);
    link.setMic("t1", false);
    const { report } = sent.filter((message) => message.report !== undefined).at(-1)!;
    expect(report).toMatchObject({
      route: "direct",
      loopback: { ice: "failed", sender: 1, receiver: 1 },
    });
    link.dispose();
  });

  it("says of the attempt that goes on, not of one before it, and gives up each that hangs", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string; report?: MicReport }[] = [];
    link.setSender((message) => sent.push(message));
    const pass = (ms: number) => {
      for (let at = 0; at < ms; at += 500) {
        h.context().currentTime += 0.5;
        vi.advanceTimersByTime(500);
      }
    };
    link.play(tone(480));
    await flush();
    pass(5_000);
    expect([link.route(), FakePeer.all.length]).toEqual(["direct", 2]);

    link.setMic("t1", true);
    await vi.waitFor(() => expect(FakePeer.all).toHaveLength(4));
    await flush();
    FakePeer.all.at(-1)!.ice("checking");
    link.setMic("t1", false);
    const { report } = sent.at(-1)!;
    expect(report!.loopback).toEqual({ ice: "checking", sender: 1, receiver: 1 });

    pass(5_000);
    link.setMic("t1", true);
    await vi.waitFor(() => expect(FakePeer.all).toHaveLength(6));
    link.dispose();
  });

  it("without WebRTC, holds the microphone until all of a late burst has played", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.setMic("t1", true);
    await vi.waitFor(() => expect(sent.some((message) => message.t === "mic-state")).toBe(true));
    const context = h.context();
    // 1.7 s of sound that arrive at once.
    for (let frame = 0; frame < 20; frame++) link.play(tone(2048));
    context.currentTime = 1.5;
    micFrames(h.mic(), 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(0);
    context.currentTime = 2.5;
    micFrames(h.mic(), 0.1);
    expect(sent.filter((message) => message.t === "mic-pcm")).toHaveLength(1);
    link.dispose();
  });

  it("falls back to Web Audio when the loopback does not connect, and retries once the microphone is on", async () => {
    const h = harness({ safari: false });
    const link = createVoiceLink(undefined, h.env);
    const sent: { t: string }[] = [];
    link.setSender((message) => sent.push(message));
    link.play(tone(480));
    await flush();
    expect(link.route()).toBe("pending");
    const context = h.context();
    for (let look = 0; look < 10; look++) {
      context.currentTime += 0.5;
      vi.advanceTimersByTime(500);
    }
    expect(link.route()).toBe("direct");
    expect(FakePeer.all.every((peer) => peer.closed)).toBe(true);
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
    const link = createVoiceLink(undefined, h.env);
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
    const link = createVoiceLink(undefined, h.env);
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

type Sent = { t: string; tab: string; ok?: boolean; report?: MicReport };

describe("a microphone that gives nothing", () => {
  beforeEach(() => {
    FakePeer.all = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A link whose device answers each question with another track, once `answer` lets it. */
  function device(options: { safari?: boolean; waits?: boolean } = {}) {
    const h = harness(options);
    /** Why the device gives nothing from now on. */
    const denied = { why: "" };
    const tracks: FakeTrack[] = [];
    const answers: ((no?: string) => void)[] = [];
    /** When it was asked. */
    const asked: number[] = [];
    h.env.getUserMedia = () =>
      new Promise((resolve, reject) => {
        asked.push(Date.now());
        const answer = (no = denied.why) => {
          if (no) return reject(Object.assign(new Error(no), { name: no }));
          const track = new FakeTrack(`mic ${tracks.length}`);
          tracks.push(track);
          resolve(new FakeStream([track]) as unknown as MediaStream);
        };
        if (options.waits) answers.push(answer);
        else answer();
      });
    const sent: Sent[] = [];
    const silent: boolean[] = [];
    const link = createVoiceLink((is) => silent.push(is), h.env);
    link.setSender((message) => sent.push(message as Sent));
    const pass = async (ms: number, each: () => void = () => undefined) => {
      await flush();
      for (let at = 0; at < ms; at += 100) {
        each();
        vi.advanceTimersByTime(100);
        await flush();
      }
    };
    const pcm = () => sent.filter(({ t, report }) => t === "mic-pcm" && report === undefined);
    const reports = () => sent.flatMap(({ report }) => report ?? []);
    const states = () => sent.filter(({ t }) => t === "mic-state").map(({ ok }) => ok);
    /** The context in which frames come, if any does. */
    const recording = () => h.mics.filter((context) => context.recorder?.onPiece != null);
    const open = () => tracks.filter(({ stopped }) => !stopped);
    return {
      ...h,
      denied,
      asked,
      link,
      sent,
      silent,
      tracks,
      answers,
      pass,
      pcm,
      reports,
      states,
      recording,
      open,
    };
  }
  const says = (context: FakeContext, value = 0.1) => {
    context.currentTime += 0.1;
    micFrames(context, value);
  };

  it("is recorded in a fresh context, with the same answer of the device", async () => {
    const d = device({ safari: false });
    d.link.unlock();
    d.link.setMic("t1", true);
    await d.pass(100);
    expect(d.mics).toHaveLength(1);
    // The context says that it runs, and no frame comes.
    await d.pass(1_000);
    expect(d.mics).toHaveLength(2);
    expect(d.mics[0]!.state).toBe("closed");
    expect(d.recording()).toEqual([d.mic()]);
    expect(d.tracks).toHaveLength(1);
    await d.pass(3_000, () => says(d.mic()));
    expect(d.mics).toHaveLength(2);
    expect(d.pcm()).toHaveLength(30);
    // The page is told once.
    expect(d.states()).toEqual([true]);
    expect(d.silent).toEqual([]);
    d.link.setMic("t1", false);
    expect(d.reports()).toMatchObject([
      { isOn: false, frames: 30, level: "loud", renewed: 1, context: "running", rate: 24_000 },
    ]);
    d.link.dispose();
  });

  it("is asked for again where that does not help, a few times, and the person is told", async () => {
    const d = device({ safari: false });
    d.link.setMic("t1", true);
    await d.pass(6_100);
    expect([d.mics.length, d.tracks.length]).toEqual([3, 2]);
    expect(d.open()).toEqual([d.tracks[1]]);
    expect(d.silent).toEqual([]);
    await d.pass(60_000);
    expect([d.mics.length, d.tracks.length]).toEqual([5, 3]);
    expect(d.silent).toEqual([true]);
    expect(d.reports()).toMatchObject([{ isOn: true, frames: 0, level: "silent", renewed: 2 }]);
    // Some things start only as the person acts.
    d.link.unlock();
    await flush();
    expect(d.mics).toHaveLength(6);
    await d.pass(1_000, () => says(d.mic()));
    expect(d.silent).toEqual([true, false]);
    expect(d.pcm()).toHaveLength(10);
    d.link.dispose();
    expect(d.open()).toEqual([]);
  });

  it("is waited for as a headset takes its time after each question", async () => {
    for (const early of [undefined, 0]) {
      const d = device({ safari: false });
      const born = () => Date.now() - d.asked.at(-1)!;
      d.link.setMic("t1", true);
      await d.pass(9_000, () => {
        const value = born() < 4_900 ? early : 0.1;
        if (value !== undefined) says(d.mic(), value);
        else d.mic().currentTime += 0.1;
      });
      expect(d.asked).toHaveLength(1);
      expect(d.silent).toEqual([]);
      expect(d.pcm().length).toBeGreaterThanOrEqual(40);
      d.link.dispose();
    }
  });

  it("is taken away for good by the person's word, and the page is told", async () => {
    const d = device({ safari: false });
    d.link.setMic("t1", true);
    await d.pass(1_000, () => says(d.mic()));
    d.denied.why = "NotAllowedError";
    d.tracks[0]!.readyState = "ended";
    await d.pass(20_000);
    for (let touch = 0; touch < 5; touch++) {
      d.link.unlock();
      await d.pass(1_500);
    }
    expect(d.asked).toHaveLength(2);
    expect(d.states()).toEqual([true, false]);
    // The page may show it as on.
    expect(d.silent).toEqual([true]);
    d.link.setMic("t1", false);
    expect(d.silent).toEqual([true, false]);
    d.link.dispose();
  });

  it("is told of when all it gives is silence, not when a person says nothing for a while", async () => {
    const d = device({ safari: false });
    d.link.setMic("t1", true);
    await d.pass(7_900, () => says(d.mic(), 0));
    expect(d.silent).toEqual([]);
    await d.pass(1_000, () => says(d.mic(), 0));
    expect(d.silent).toEqual([true]);
    // And asked for again then.
    expect(d.tracks).toHaveLength(2);
    await d.pass(1_000, () => says(d.mic(), 0.001));
    expect(d.silent).toEqual([true, false]);
    await d.pass(30_000, () => says(d.mic(), 0));
    expect(d.silent).toEqual([true, false]);
    expect(d.tracks).toHaveLength(2);
    d.link.setMic("t1", false);
    expect(d.reports().at(-1)).toMatchObject({ isOn: false, level: "quiet", renewed: 1 });
    d.link.dispose();
  });

  it("is asked for again when the device has ended or muted it", async () => {
    for (const what of ["ended", "muted"]) {
      const d = device({ safari: false });
      d.link.setMic("t1", true);
      await d.pass(1_000, () => says(d.mic()));
      if (what === "ended") d.tracks[0]!.readyState = "ended";
      else d.tracks[0]!.muted = true;
      await d.pass(1_200, () => says(d.mic(), 0));
      expect(d.tracks).toHaveLength(2);
      expect(d.open()).toEqual([d.tracks[1]]);
      d.link.dispose();
    }
  });

  it("goes on as the page is seen again, and is left alone while it is not", async () => {
    const d = device();
    d.link.unlock();
    d.link.setMic("t1", true);
    await d.pass(1_000, () => says(d.mic()));
    const before = d.mics.length;
    d.document.visibilityState = "hidden";
    // A computer's goes on in the background.
    await d.pass(1_000, () => says(d.mic()));
    expect(d.pcm()).toHaveLength(20);
    // A phone's stands still.
    d.mic().state = "interrupted";
    await d.pass(10_000);
    expect(d.mics).toHaveLength(before);
    d.document.visibilityState = "visible";
    d.link.seen();
    await d.pass(1_100);
    expect(d.mics).toHaveLength(before + 1);
    await d.pass(1_000, () => says(d.mic()));
    expect(d.pcm()).toHaveLength(30);
    expect(d.states()).toEqual([true]);
    expect(d.silent).toEqual([]);
    d.link.dispose();
  });

  it("goes on in the context it has, where that only has to be told to", async () => {
    const d = device();
    d.link.unlock();
    d.link.setMic("t1", true);
    await flush();
    d.mic().resume = async () => void (d.mic().state = "running");
    await d.pass(1_000, () => says(d.mic()));
    d.mic().state = "suspended";
    await d.pass(600);
    expect(d.mic().state).toBe("running");
    await d.pass(2_000, () => says(d.mic()));
    expect(d.mics).toHaveLength(1);
    expect(d.pcm()).toHaveLength(30);
    d.link.dispose();
  });

  it("is open once, whatever the order of on, off and the device's answers", async () => {
    const d = device({ safari: false, waits: true });
    d.link.setMic("t1", true);
    d.link.setMic("t1", false);
    d.link.setMic("t1", true);
    // One question, and its answer is for who wants it now.
    expect(d.answers).toHaveLength(1);
    d.answers[0]!();
    await flush();
    expect(d.states()).toEqual([true]);
    expect(d.recording()).toHaveLength(1);
    // Off, and on for another tab, while the device is asked again.
    d.link.setMic("t1", false);
    d.link.setMic("t1", true);
    d.link.setMic("t2", true);
    expect(d.answers).toHaveLength(2);
    d.answers[1]!();
    await flush();
    expect(d.open()).toEqual([d.tracks[1]]);
    says(d.mic());
    expect(d.pcm().map(({ tab }) => tab)).toEqual(["t2"]);
    // Nobody wants it by the time of the answer.
    d.link.setMic("t2", false);
    d.link.setMic("t2", true);
    d.link.setMic("t2", false);
    d.answers[2]!();
    await flush();
    expect(d.open()).toEqual([]);
    expect(d.recording()).toEqual([]);
    d.link.dispose();
  });

  it("says that it is not allowed to who asked, and asks again for one that is only not there", async () => {
    const d = device({ safari: false, waits: true });
    d.link.setMic("t1", true);
    d.answers[0]!("NotAllowedError");
    await flush();
    expect(d.states()).toEqual([false]);
    expect(d.silent).toEqual([]);
    d.link.setMic("t1", true);
    d.answers[1]!();
    await flush();
    d.tracks[0]!.readyState = "ended";
    await d.pass(1_100);
    expect(d.answers).toHaveLength(3);
    d.answers[2]!("NotFoundError");
    await flush();
    expect(d.states()).toEqual([false, true]);
    await d.pass(5_100);
    expect(d.answers).toHaveLength(4);
    d.answers[3]!();
    await d.pass(500, () => says(d.mic()));
    expect(d.pcm()).toHaveLength(5);
    d.link.dispose();
  });

  it("is not opened by a yes that comes later than the page waits", async () => {
    const d = device({ safari: false, waits: true });
    d.link.setMic("t1", true);
    await d.pass(56_000);
    d.answers[0]!();
    await flush();
    expect(d.open()).toEqual([]);
    expect(d.states()).toEqual([false]);
    d.link.dispose();
  });

  it("is asked for anew where a question gets no answer", async () => {
    const d = device({ safari: false, waits: true });
    d.link.setMic("t1", true);
    await d.pass(5_000);
    // Said once more, as the gateway does; and again by a page that waits no longer.
    d.link.setMic("t1", true);
    expect(d.answers).toHaveLength(1);
    await d.pass(56_000);
    d.link.setMic("t1", true);
    expect(d.answers).toHaveLength(2);
    d.link.setMic("t1", false);
    await d.pass(11_000);
    d.link.setMic("t1", true);
    expect(d.answers).toHaveLength(3);
    d.answers[0]!("NotAllowedError");
    await flush();
    expect(d.states()).toEqual([]);
    d.answers[2]!();
    await flush();
    d.answers[1]!();
    await flush();
    expect(d.open()).toEqual([d.tracks[0]]);
    // Nor does one in the middle stand in the way.
    d.tracks[0]!.readyState = "ended";
    await d.pass(1_100);
    expect(d.answers).toHaveLength(4);
    await d.pass(12_000);
    expect(d.answers).toHaveLength(5);
    d.answers[4]!();
    await d.pass(500, () => says(d.mic()));
    expect(d.states()).toEqual([true]);
    expect(d.pcm()).toHaveLength(5);
    d.link.dispose();
  });

  it("is asked for anew by who came while a question had no answer yet", async () => {
    for (const first of [true, false]) {
      const d = device({ safari: false, waits: true });
      d.link.setMic("t1", true);
      await d.pass(3_000);
      d.link.setMic("t1", false);
      d.link.setMic("t1", true);
      await d.pass(9_900);
      expect(d.answers).toHaveLength(1);
      await d.pass(200);
      expect(d.answers).toHaveLength(2);
      d.answers[first ? 0 : 1]!();
      await flush();
      expect(d.states()).toEqual([true]);
      d.answers[first ? 1 : 0]!();
      await flush();
      expect(d.open()).toEqual([d.tracks[0]]);
      d.link.dispose();
    }
  });

  it("takes back what it said as soon as frames come from one that was heard before", async () => {
    const d = device({ safari: false });
    d.link.setMic("t1", true);
    await d.pass(1_000, () => says(d.mic()));
    await d.pass(9_000);
    expect(d.silent).toEqual([true]);
    await d.pass(1_000, () => says(d.mic(), 0));
    expect(d.silent).toEqual([true, false]);
    d.link.dispose();
  });

  it("is set up anew as often as it takes, and nothing that is heard is cut", async () => {
    const sound = encodeVoiceSamples(new Float32Array(24_000).fill(0.5));
    // A headset gives nothing for a while, or silence, or its context is interrupted.
    for (const gives of [undefined, 0, "interrupted"]) {
      const d = device({ safari: false });
      let at = 0;
      d.link.unlock();
      d.link.setMic("t1", true);
      await d.pass(40_000, () => {
        if (at % 10 === 0) d.link.play(sound);
        if (at % 50 === 0) d.link.unlock();
        at += 1;
        d.context().currentTime += 0.1;
        if (gives === 0) says(d.mic(), 0);
        if (gives === "interrupted" && d.mics.length > 0) d.mic().state = gives;
      });
      expect(d.mics.length).toBeGreaterThan(1);
      expect(d.mics.filter(({ state }) => state !== "closed")).toEqual([d.mic()]);
      expect(d.contexts.map(({ state }) => state)).toEqual(["running"]);
      d.link.dispose();
    }
  });

  it("is set up anew where a context does not take it", async () => {
    const d = device({ safari: false });
    const made = d.env.createMicContext;
    d.env.createMicContext = () => {
      const context = made();
      if (d.mics.length === 1)
        context.createMediaStreamSource = () => {
          throw new Error("another rate");
        };
      return context;
    };
    d.link.setMic("t1", true);
    await d.pass(1_100);
    expect(d.states()).toEqual([true]);
    expect(d.mics).toHaveLength(2);
    await d.pass(500, () => says(d.mic()));
    expect(d.pcm()).toHaveLength(5);
    d.link.dispose();
  });

  it("is reported with a frame that an older gateway passes on unheard", async () => {
    const d = device({ safari: false });
    d.link.setMic("t1", true);
    await d.pass(500, () => says(d.mic()));
    d.link.setSender(null);
    const last = d.sent.at(-1) as unknown as { pcm: string; report: MicReport };
    expect(last.report).toEqual({
      ...{ isOn: false, seconds: 1, frames: 5, held: 0, level: "loud", renewed: 0 },
      ...{ context: "running", rate: 24_000, route: "pending", breaks: 0 },
      loopback: { ice: "new", sender: 1, receiver: 1 },
    });
    expect(last.pcm).toBe(encodeVoiceSamples(new Float32Array(240)));
    d.link.dispose();
  });
});

describe("a context that plays nothing", () => {
  beforeEach(() => {
    FakePeer.all = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const tone = encodeVoiceSamples(new Float32Array(2_400).fill(0.5));
  const pass = (ms: number, each: () => void = () => undefined) => {
    for (let at = 0; at < ms; at += 100) {
      each();
      vi.advanceTimersByTime(100);
    }
  };

  it("is thrown away where its clock stands, a few times, until the person acts", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    pass(3_000, () => {
      link.play(tone);
      h.context().currentTime += 0.1;
    });
    expect(h.contexts).toHaveLength(1);
    pass(1_100, () => link.play(tone));
    expect(h.contexts).toHaveLength(2);
    expect(h.contexts[0]!.state).toBe("closed");
    pass(60_000, () => link.play(tone));
    expect(h.contexts).toHaveLength(5);
    link.unlock();
    pass(1_100, () => link.play(tone));
    expect(h.contexts).toHaveLength(6);
    link.dispose();
  });

  it("is looked at with the microphone on as well, and waited for longer", async () => {
    const h = harness({ webrtc: false });
    const link = createVoiceLink(undefined, h.env);
    link.setMic("t1", true);
    await flush();
    const plays = () => {
      link.play(tone);
      h.mic().currentTime += 0.1;
    };
    pass(1_900, plays);
    expect(h.contexts).toHaveLength(1);
    pass(700, plays);
    expect(h.contexts).toHaveLength(2);
    expect(h.contexts[0]!.state).toBe("closed");
    expect(h.mics.map(({ state }) => state)).toContain("running");
    link.dispose();
  });

  it("waits for the person's first action where the browser wants one", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    link.play(tone);
    h.context().state = "suspended";
    pass(10_000, () => link.play(tone));
    expect(h.contexts).toHaveLength(1);
    link.dispose();
  });

  it("is made anew on the way back to the page, by itself or as the person acts", async () => {
    for (const state of ["interrupted", "running"]) {
      const h = harness();
      const link = createVoiceLink(undefined, h.env);
      link.unlock();
      h.context().state = state;
      link.seen();
      pass(1_100);
      expect(h.contexts[0]!.state).toBe("closed");
      link.unlock();
      expect(h.contexts).toHaveLength(2);
      // One that goes on stays.
      link.seen();
      pass(3_000, () => (h.context().currentTime += 0.1));
      h.context().state = "interrupted";
      link.unlock();
      expect(h.contexts).toHaveLength(3);
      link.dispose();
    }
  });

  it("gets another WebRTC path where the one it had did not come back with the page", async () => {
    const h = harness();
    const link = createVoiceLink(undefined, h.env);
    link.play(tone);
    await connectLoopback();
    link.seen();
    expect(link.route()).toBe("webrtc");
    FakePeer.all[1]!.iceConnectionState = "disconnected";
    link.seen();
    expect(link.route()).toBe("pending");
    link.play(tone);
    await connectLoopback();
    expect(link.route()).toBe("webrtc");
    expect(h.body.children.size).toBe(1);
    link.dispose();
  });

  it("goes on as Safari says that an interruption is over", () => {
    const h = harness();
    let changed = () => {};
    const session = Object.assign(h.session, { state: "active" }) as { state: string };
    Object.assign(session, {
      addEventListener: (_: string, listener: () => void) => (changed = listener),
      removeEventListener: () => (changed = () => {}),
    });
    const link = createVoiceLink(undefined, h.env);
    link.unlock();
    const context = h.context();
    context.state = "suspended";
    const resumed = context.resumed;
    changed();
    expect(context.resumed).toBe(resumed);
    for (const state of ["interrupted", "active"]) {
      session.state = state;
      changed();
    }
    expect(context.resumed).toBe(resumed + 1);
    link.dispose();
  });
});
