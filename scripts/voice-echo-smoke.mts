// Claude's voice must be heard once, and must not come back as the person's microphone.
//
// Once: what the remote page plays carries marks (lib/voice-marks.mts) that are counted in what the
// agent sends on ("page"), in what the page's microphone hears and in what the viewer plays
// ("sound"). Each way a page can play a voice must be heard as often as the browser itself would
// play it, and after a stall the frames that arrive at once must play one after another.
//
// Not back: two places could carry it back, and this checks both in a real browser:
//
// "server": the remote page's microphone is the agent's voice bridge (packages/agent/src/voice.ts;
// the server image has no sound server and no sound device, so nothing else is in between). The
// page plays a loud tone through Web Audio and through an <audio> element, the way Claude speaks,
// while it records its microphone with no one talking: the tone must reach the viewer and the
// microphone must stay silent. Then the viewer sends a tone, which the microphone must carry.
//
// "viewer": the viewer (packages/viewer/src/media/voice.ts) must play the page's sound through a
// WebRTC remote track on an <audio> element of its own document, which is what phones' and
// Chrome's echo cancellers know to remove, and ask for the microphone with echo cancellation on.
// A fake capture device stands in for the microphone, so the correlation between what is played
// and what is sent is reported as well; a fake device does not hear the speaker, so that number
// cannot show that a real device's echo canceller works, only that nothing feeds the playback
// into the microphone inside the browser.
//
// And the microphone comes back: the browser's own contexts and tracks are stopped behind the
// viewer's back, as a phone does to a page in the background, and asked for twice at once.
//
// VOICE_SMOKE_BROWSER=chromium (default) or webkit picks the viewer's engine; CHROME_PATH picks
// the Chromium binary (Playwright's own by default); VOICE_SMOKE_CDP connects to a Chromium that
// is already running (e.g. the one in the server image) for the "server" part instead;
// VOICE_SMOKE_ONLY=server or viewer runs one of the two.
//
// Playwright's WebKit has no capture device: a tone of the page's own stands in for it there. And its
// WebRTC makes noise of any sound that a page sends itself, so what is played that way is not looked
// at. It is no iPhone: what iOS does to a context, a track or the audio session is not in it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { decodeVoiceSamples } from "../packages/protocol/src/index";
// In the pages this name is a global of the same functions (`scripts.marks`).
import * as Marks from "./lib/voice-marks.mts";

const require = createRequire(resolve("packages/agent/package.json"));
const esbuild = require("esbuild") as typeof import("esbuild");

/** What Vite makes of `?worker&url`: the script by itself, at an address, where the server below has it. */
const worklet = { script: "" };
const workletAsAddress: import("esbuild").Plugin = {
  name: "worklet",
  setup(build) {
    build.onLoad({ filter: /\.worklet\.ts$/ }, async ({ path, suffix }) => {
      if (suffix !== "?worker&url") return null;
      const { outputFiles } = await esbuild.build({ entryPoints: [path], write: false });
      worklet.script = outputFiles[0]!.text;
      return { contents: `export default "/recorder.js"`, loader: "js" };
    });
  },
};

async function bundle(entry: string, name: string): Promise<string> {
  const result = await esbuild.build({
    stdin: {
      contents: `export * from ${JSON.stringify(resolve(entry))};`,
      resolveDir: resolve("."),
      loader: "ts",
    },
    bundle: true,
    format: "iife",
    globalName: name,
    write: false,
    target: "es2020",
    plugins: [workletAsAddress],
  });
  return result.outputFiles[0]!.text;
}

const scripts = {
  agent: await bundle("packages/agent/src/voice.ts", "AgentVoice"),
  viewer: await bundle("packages/viewer/src/media/voice.ts", "ViewerVoice"),
  marks: await bundle("scripts/lib/voice-marks.mts", "Marks"),
};

const server = createServer((request, response) => {
  const name = request.url?.slice(1) ?? "";
  if (name === "recorder.js") {
    response.writeHead(200, { "content-type": "text/javascript" }).end(worklet.script);
    return;
  }
  if (name === "agent.js" || name === "viewer.js" || name === "marks.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(scripts[name.slice(0, -3) as keyof typeof scripts]);
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><meta charset=utf-8><title>voice</title><body></body>");
});
await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
const port = (server.address() as { port: number }).port;
const host = process.env.VOICE_SMOKE_HOST ?? "127.0.0.1";
const origin = `http://${host === "127.0.0.1" ? "localhost" : host}:${port}`;

const engine = process.env.VOICE_SMOKE_BROWSER ?? "chromium";

async function load(page: Page, ...names: string[]) {
  if (engine === "webkit") await page.addInitScript(toneForMicrophone);
  await page.goto(`${origin}/`);
  // tsx keeps function names with a helper the page does not have.
  await page.evaluate("globalThis.__name = (fn) => fn");
  for (const name of names) await page.addScriptTag({ url: `${origin}/${name}` });
  // As the workbench does (viewer/src/main.tsx): from here on no script is loaded but the recorder's.
  if (names.includes("viewer.js"))
    await page.evaluate(() => {
      const policy = document.createElement("meta");
      policy.httpEquiv = "Content-Security-Policy";
      policy.content = `script-src ${(window as any).ViewerVoice.RECORDER_ADDRESS}`;
      document.head.append(policy);
    });
}

/** The device's answer is a tone of 440 Hz, made in the page, a moment after it is asked. */
function toneForMicrophone() {
  const asked = { times: 0, open: 0, most: 0 };
  Object.assign(window, { asked });
  // On the prototype: WebKit lets go of `navigator.mediaDevices`, with all that was put on it.
  MediaDevices.prototype.getUserMedia = async () => {
    asked.times += 1;
    asked.open += 1;
    asked.most = Math.max(asked.most, asked.open);
    await new Promise((done) => setTimeout(done, 80));
    asked.open -= 1;
    const on = new AudioContext();
    void on.resume();
    const tone = on.createOscillator();
    const into = on.createMediaStreamDestination();
    tone.connect(into);
    tone.start();
    return into.stream;
  };
}

const heardIn = (frames: readonly string[], count: number) => {
  const sounds = frames.map(decodeVoiceSamples);
  const recording = new Float32Array(sounds.reduce((sum, sound) => sum + sound.length, 0));
  let at = 0;
  for (const sound of sounds) {
    recording.set(sound, at);
    at += sound.length;
  }
  return Marks.heardOrder(recording, count);
};

/**
 * Each mark is heard this many times and in its order. `missing`: so many may be lost, as a path that is being
 * replaced skips a moment, and this test's own recorder one on a busy machine. None may be heard more often.
 */
function assertHeard(
  what: string,
  heard: readonly number[],
  times: number,
  count: number,
  missing = 0,
) {
  const shown = `${what}: ${heard.join(" ") || "silence"}`;
  assert.ok(
    heard.every((id, index) => index === 0 || id >= heard[index - 1]!),
    `in order, ${shown}`,
  );
  for (let id = 0; id < count; id++)
    assert.ok(heard.filter((one) => one === id).length <= times, `at most ${times}×, ${shown}`);
  assert.ok(new Set(heard).size >= (times === 0 ? 0 : count - missing), `whole, ${shown}`);
  if (times > 1) assert.ok(heard.length > count, `${times}×, ${shown}`);
}

const MARKS = 4;
/** How often the browser itself would play the sound of each scene of pageSounds. */
const PAGE_SOUNDS: Record<string, number> = {
  "Web Audio": 1,
  "Web Audio with its output off": 0,
  "Web Audio, suspended": 0,
  "Web Audio through a second output": 1,
  "a file": 1,
  "a file that starts by itself": 1,
  "a file through Web Audio, by constructor": 1,
  "a file through Web Audio, by method while it plays": 1,
  "one element, a file after another": 1,
  "a stream": 1,
  "a stream after another": 1,
  "a stream taken away": 0,
  "Web Audio beside an element that never plays": 1,
  "Web Audio beside a paused element": 1,
  "Web Audio beside a muted element": 1,
  "Web Audio with its output off beside an element": 1,
  "Web Audio beside an element that plays too": 2,
};

/** Every way a page plays a sound: what the agent sends on is what the browser would play. */
async function pageSounds(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await load(page, "agent.js", "marks.js");
  const scenes = await page.evaluate(async (count) => {
    const { marks, mark, soundFile } = Marks;
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    let sent: { audio?: string; from?: string }[] = [];
    const onlyThis = (start: any) => start(document, false);
    (window as any).AgentVoice.installVoiceBridge(window, onlyThis, (message: any) =>
      sent.push(message),
    );
    const sound = marks(count, 0.2);
    const play = (on: AudioContext) => {
      const source = on.createBufferSource();
      source.buffer = on.createBuffer(1, sound.length, 24_000);
      source.buffer.copyToChannel(sound, 0);
      source.start(on.currentTime + 0.2);
      return source;
    };
    /** The sound on a context's output and in a stream, for an element. */
    const both = (options?: object) => {
      const on = new AudioContext(options);
      const stream = on.createMediaStreamDestination();
      const source = play(on);
      source.connect(on.destination);
      source.connect(stream);
      const element = new Audio();
      element.srcObject = stream.stream;
      return { on, element };
    };
    const file = (samples: Float32Array = sound) => {
      const whole = new Float32Array(samples.length + 4_800);
      whole.set(samples, 4_800);
      return soundFile(whole);
    };
    const ended = (element: HTMLMediaElement) =>
      new Promise((done) => element.addEventListener("ended", done));
    const off = { sinkId: { type: "none" } };
    const scenes: Record<string, () => unknown> = {
      "Web Audio": () => {
        const on = new AudioContext();
        play(on).connect(on.destination);
      },
      "Web Audio with its output off": () => {
        const on = new AudioContext(off as AudioContextOptions);
        play(on).connect(on.destination);
      },
      "Web Audio, suspended": () => {
        const on = new AudioContext();
        play(on).connect(on.destination);
        return on.suspend();
      },
      "Web Audio through a second output": () => {
        const on = new AudioContext();
        const right = on.createChannelMerger(2);
        play(on).connect(right, 0, 1);
        const split = on.createChannelSplitter(2);
        right.connect(split);
        split.connect(on.destination, 1);
      },
      "a file": () => new Audio(file()).play(),
      "a file that starts by itself": () => {
        const element = document.createElement("audio");
        element.autoplay = true;
        element.src = file();
        document.body.append(element);
      },
      "a file through Web Audio, by constructor": () => {
        const element = new Audio(file());
        const on = new AudioContext();
        new MediaElementAudioSourceNode(on, { mediaElement: element }).connect(on.destination);
        return element.play();
      },
      "a file through Web Audio, by method while it plays": async () => {
        const element = new Audio(file());
        await element.play();
        const on = new AudioContext();
        on.createMediaElementSource(element).connect(on.destination);
      },
      "one element, a file after another": async () => {
        const element = new Audio();
        for (let id = 0; id < count; id++) {
          element.src = file(mark(id));
          const over = ended(element);
          await element.play();
          await over;
        }
      },
      "a stream": () => both(off).element.play(),
      "a stream after another": async () => {
        const quiet = new AudioContext().createMediaStreamDestination();
        const element = new Audio();
        element.srcObject = quiet.stream;
        await element.play();
        const { element: next } = both(off);
        element.srcObject = next.srcObject;
        await element.play();
        if (quiet.stream.getAudioTracks()[0]!.readyState !== "live")
          throw new Error("the page's own track was stopped");
      },
      "a stream taken away": async () => {
        const { element } = both(off);
        await element.play();
        element.srcObject = null;
      },
      "Web Audio beside an element that never plays": () => both(),
      "Web Audio beside a paused element": async () => {
        const { element } = both();
        await element.play();
        element.pause();
      },
      "Web Audio beside a muted element": () => {
        const { element } = both();
        element.muted = true;
        return element.play();
      },
      "Web Audio with its output off beside an element": async () => {
        const { on, element } = both();
        await (on as AudioContext & { setSinkId(sink: object): Promise<void> }).setSinkId(
          off.sinkId,
        );
        return element.play();
      },
      "Web Audio beside an element that plays too": () => both().element.play(),
    };
    const results: { name: string; frames: string[]; from: string[] }[] = [];
    for (const [name, scene] of Object.entries(scenes)) {
      sent = [];
      await scene();
      await sleep(count * 200 + 700);
      results.push({
        name,
        frames: sent.flatMap(({ audio }) => audio ?? []),
        from: sent.flatMap(({ from }) => from ?? []),
      });
    }
    return results;
  }, MARKS);
  await context.close();
  const heard = scenes.map(({ name, frames }) => ({ name, marks: heardIn(frames, MARKS) }));
  for (const { name, marks } of heard) console.log(`page, ${name}: ${marks.join(" ")}`);
  assert.deepEqual(
    heard.map(({ name }) => name),
    Object.keys(PAGE_SOUNDS),
  );
  for (const { name, marks } of heard) assertHeard(name, marks, PAGE_SOUNDS[name]!, MARKS);
  // For the log: which sources there were, each kind once and the two together at the end.
  assert.deepEqual(
    scenes.flatMap(({ from }) => from),
    ["context", "element", "context+element"],
  );
}

/**
 * 3 s of sound while the page has no time for it for 300 ms at once, again and again. Hardly a pause between the
 * marks, or a piece that is lost could be one that nobody misses.
 */
const BUSY = { marks: 60, everyS: 0.05, forMs: 300 };

/** What a busy page plays is sent whole and once, as the browser plays it whatever the page does. */
async function busyPage(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await load(page, "agent.js", "marks.js");
  const frames = await page.evaluate(async ({ marks: count, everyS, forMs }) => {
    const { marks } = Marks;
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const sent: string[] = [];
    const onlyThis = (start: any) => start(document, false);
    (window as any).AgentVoice.installVoiceBridge(window, onlyThis, ({ audio }: any) => {
      if (audio) sent.push(audio);
    });
    const on = new AudioContext();
    const source = on.createBufferSource();
    const sound = marks(count, everyS);
    source.buffer = on.createBuffer(1, sound.length, 24_000);
    source.buffer.copyToChannel(sound, 0);
    source.connect(on.destination);
    source.start(on.currentTime + 0.3);
    for (const end = performance.now() + count * everyS * 1_000 + 300; performance.now() < end;) {
      for (const until = performance.now() + forMs; performance.now() < until;);
      await sleep(20);
    }
    await sleep(700);
    return sent;
  }, BUSY);
  await context.close();
  const heard = heardIn(frames, BUSY.marks);
  console.log(`page, busy for ${BUSY.forMs} ms at once: ${heard.join(" ")}`);
  assert.deepEqual(
    heard,
    Array.from({ length: BUSY.marks }, (_, id) => id),
  );
}

/** What the person says while the workbench is busy, as a phone is with a picture, leaves it whole and once. */
async function busyDevice(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await load(page, "viewer.js", "marks.js");
  const frames = await page.evaluate(async ({ marks: count, everyS, forMs }) => {
    const { marks } = Marks;
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const on = new AudioContext();
    void on.resume();
    const microphone = on.createMediaStreamDestination();
    MediaDevices.prototype.getUserMedia = async () => microphone.stream.clone();
    const sent: string[] = [];
    let isOn = false;
    const link = (window as any).ViewerVoice.createVoiceLink();
    link.setSender(({ t, pcm }: any) => {
      isOn ||= t === "mic-state";
      if (t === "mic-pcm" && pcm) sent.push(pcm);
    });
    link.unlock();
    link.setMic("t1", true);
    for (const until = performance.now() + 5_000; performance.now() < until;) {
      if (isOn && sent.length > 2) break;
      await sleep(20);
    }
    const source = on.createBufferSource();
    const sound = marks(count, everyS);
    source.buffer = on.createBuffer(1, sound.length, 24_000);
    source.buffer.copyToChannel(sound, 0);
    source.connect(microphone);
    source.start(on.currentTime + 0.3);
    for (const end = performance.now() + count * everyS * 1_000 + 300; performance.now() < end;) {
      for (const until = performance.now() + forMs; performance.now() < until;);
      await sleep(20);
    }
    await sleep(700);
    link.dispose();
    return sent;
  }, BUSY);
  await context.close();
  const heard = heardIn(frames, BUSY.marks);
  console.log(`microphone, busy for ${BUSY.forMs} ms at once: ${heard.join(" ")}`);
  assert.deepEqual(
    heard,
    Array.from({ length: BUSY.marks }, (_, id) => id),
  );
}

/** 3 s of sound: a stall holds back 1.5 s of its frames, which then arrive at once. */
const STALL = { marks: 30, everyS: 0.1, fromFrame: 10, frames: 18 };

/** What the person says arrives after a stall: Claude's microphone hears it once, in order. */
async function lateMicrophone(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await load(page, "agent.js", "marks.js");
  // The microphone is allowed to be 1 s late: a stall of half that of the viewer's.
  const recording = await page.evaluate(async ({ marks: count, everyS, fromFrame }) => {
    const { marks, frames, recordTrack } = Marks;
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const onlyThis = (start: any) => start(document, false);
    const bridge = (window as any).AgentVoice.installVoiceBridge(window, onlyThis, () => undefined);
    const asked = navigator.mediaDevices.getUserMedia({ audio: true });
    bridge.receive({ state: true });
    const stop = recordTrack((await asked).getAudioTracks()[0]!);
    await sleep(200);
    const sound = frames(marks(count, everyS));
    const started = performance.now();
    for (const [index, pcm] of sound.entries()) {
      const stalled = index >= fromFrame && index < fromFrame + 9;
      const due = ((stalled ? fromFrame + 9 : index) * 2048) / 24;
      await sleep(Math.max(0, started + due - performance.now()));
      bridge.receive({ pcm });
    }
    await sleep(1500);
    return stop();
  }, STALL);
  await context.close();
  const heard = heardIn([recording], STALL.marks);
  console.log("microphone after a stall:", heard.join(" "));
  assertHeard("microphone", heard, 1, STALL.marks, 2);
}

/** What the viewer plays, on either path, after a stall and while the path changes. */
async function viewerSounds(browser: Browser, engine: string) {
  for (const route of engine === "webkit" ? ["direct"] : ["webrtc", "direct"]) {
    const context = await browser.newContext(
      engine === "chromium" ? { permissions: ["microphone"] } : {},
    );
    const page = await context.newPage();
    await load(page, "marks.js", "viewer.js");
    const stopTapping = await tapping(page);
    const result = await page.evaluate(
      async ({ stall, route }) => {
        const { marks, frames, recordSpeaker } = Marks;
        const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
        if (route === "direct") (window as any).RTCPeerConnection = undefined;
        const link = (window as any).ViewerVoice.createVoiceLink();
        const sound = frames(marks(stall.marks * 2, stall.everyS));
        const stop = recordSpeaker();
        const say = async (
          part: string[],
          stalls: boolean,
          before: (index: number) => void = () => undefined,
        ) => {
          const started = performance.now();
          for (const [index, pcm] of part.entries()) {
            const last = stall.fromFrame + stall.frames;
            const late = stalls && index >= stall.fromFrame && index < last;
            const due = ((late ? last : index) * 2048) / 24;
            await sleep(Math.max(0, started + due - performance.now()));
            before(index);
            link.play(pcm);
          }
          await sleep(2500);
        };
        link.setSender(() => undefined);
        link.unlock();
        link.setMic("t1", true);
        for (let waited = 0; waited < 6000 && link.route() === "pending"; waited += 50)
          await sleep(50);
        const reached = link.route();
        const half = Math.ceil(sound.length / 2);
        await say(sound.slice(0, half), true);
        // The connection is lost and back in the middle of the rest.
        await say(sound.slice(half), false, (index) => {
          if (index !== 12) return;
          link.setSender(null);
          link.setSender(() => undefined);
        });
        link.dispose();
        return { reached, recording: stop() };
      },
      { stall: STALL, route },
    );
    stopTapping();
    await context.close();
    const heard = heardIn([result.recording], STALL.marks * 2);
    console.log(`sound (${engine}, ${route}), a stall and a reconnect: ${heard.join(" ")}`);
    assert.equal(result.reached, route);
    assertHeard(`sound, ${route}`, heard, 1, STALL.marks * 2, 3);
  }
}

/** The page plays a tone the way Claude speaks and records its own microphone meanwhile. */
async function serverSide(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await load(page, "agent.js");
  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const outgoing: { audio?: string; mic?: boolean }[] = [];
    const onlyThis = (start: any) => start(document, false);
    const bridge = (window as any).AgentVoice.installVoiceBridge(window, onlyThis, (message: any) =>
      outgoing.push(message),
    );
    // Claude's sound: Web Audio straight to the speaker, and a stream on an <audio> element.
    const speaker = new AudioContext();
    await speaker.resume();
    const tone = speaker.createOscillator();
    tone.frequency.value = 440;
    const loud = speaker.createGain();
    loud.gain.value = 0.8;
    tone.connect(loud);
    loud.connect(speaker.destination);
    const streamOut = speaker.createMediaStreamDestination();
    loud.connect(streamOut);
    tone.start();
    const element = document.createElement("audio");
    element.srcObject = streamOut.stream;
    document.body.append(element);
    await element.play().catch(() => undefined);

    // The page's microphone: granted by the viewer, with no one speaking.
    const asked = navigator.mediaDevices.getUserMedia({ audio: true });
    await sleep(50);
    bridge.receive({ state: true });
    const mic = await asked;
    const recorder = new AudioContext();
    await recorder.resume();
    const source = recorder.createMediaStreamSource(mic);
    const processor = recorder.createScriptProcessor(2048, 1, 1);
    let peak = 0;
    let frames = 0;
    processor.onaudioprocess = (event) => {
      frames += 1;
      for (const sample of event.inputBuffer.getChannelData(0))
        peak = Math.max(peak, Math.abs(sample));
    };
    source.connect(processor);
    processor.connect(recorder.destination);
    await sleep(2500);
    const silentPeak = peak;
    const silentFrames = frames;
    const audioMessages = outgoing.filter((message) => typeof message.audio === "string");
    let sentPeak = 0;
    for (const message of audioMessages.slice(-5)) {
      const binary = atob(message.audio!);
      for (let index = 0; index + 1 < binary.length; index += 2) {
        const value = binary.charCodeAt(index) | (binary.charCodeAt(index + 1) << 8);
        sentPeak = Math.max(
          sentPeak,
          Math.abs((value >= 0x8000 ? value - 0x10000 : value) / 32767),
        );
      }
    }

    // The viewer's microphone: a tone the page's microphone must carry.
    peak = 0;
    const samples = new Int16Array(2400);
    for (let index = 0; index < samples.length; index++)
      samples[index] = Math.round(Math.sin((2 * Math.PI * 300 * index) / 24_000) * 16_000);
    const bytes = new Uint8Array(samples.buffer);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    for (let index = 0; index < 10; index++) {
      bridge.receive({ pcm: btoa(binary) });
      await sleep(100);
    }
    await sleep(500);
    return {
      silentPeak,
      silentFrames,
      sentPeak,
      audioMessages: audioMessages.length,
      micPeak: peak,
      askedMic: outgoing.some((message) => message.mic === true),
    };
  });
  await context.close();
  console.log("server:", JSON.stringify(result));
  assert.ok(result.askedMic, "the page's getUserMedia asks the viewer for the microphone");
  assert.ok(result.audioMessages > 5, "Claude's sound reaches the viewer");
  assert.ok(result.sentPeak > 0.3, `Claude's sound is loud on the way out (${result.sentPeak})`);
  assert.ok(result.silentFrames > 5, "the page's microphone was recorded");
  assert.ok(
    result.silentPeak < 1e-4,
    `the page's microphone stays silent while Claude speaks (peak ${result.silentPeak})`,
  );
  assert.ok(result.micPeak > 0.2, `the viewer's microphone reaches the page (${result.micPeak})`);
}

/** The viewer plays a tone the remote page sent while its microphone is on. */
async function viewerSide(browser: Browser, engine: string) {
  const context = await browser.newContext(
    engine === "chromium" ? { permissions: ["microphone"] } : {},
  );
  const page = await context.newPage();
  await load(page, "viewer.js");
  const stopTapping = await tapping(page);
  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const voice = (window as any).ViewerVoice;
    const granted: MediaStream[] = [];
    const constraints: MediaStreamConstraints[] = [];
    const native = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (given) => {
      constraints.push(given!);
      const stream = await native(given);
      granted.push(stream);
      return stream;
    };
    const link = voice.createVoiceLink();
    const sent: { t: string; pcm?: string; ok?: boolean }[] = [];
    link.setSender((message: any) => sent.push(message));
    link.unlock();
    const elementsBeforeVoice = document.querySelectorAll("audio").length;
    // Voice mode opens the microphone; that also readies the WebRTC path for Claude's answer.
    link.setMic("t1", true);
    for (let waited = 0; waited < 5000; waited += 50) {
      if (sent.some((message) => message.t === "mic-state")) break;
      await sleep(50);
    }
    for (let waited = 0; waited < 6000 && link.route() === "pending"; waited += 50) await sleep(50);
    const route = link.route();
    const micOk = sent.find((message) => message.t === "mic-state")?.ok === true;
    const settings = granted[0]?.getAudioTracks()[0]?.getSettings() ?? {};

    const elements = [...document.querySelectorAll("audio")];
    const element = elements[0];
    const playing = element?.srcObject as MediaStream | undefined;
    const elementInDocument = element?.isConnected ?? false;

    // Claude speaks: a 1 kHz tone in the voice wire format, at the rate it arrives.
    const toneFrame = (offset: number) => {
      const samples = new Int16Array(2048);
      for (let index = 0; index < samples.length; index++)
        samples[index] = Math.round(
          Math.sin((2 * Math.PI * 1000 * (index + offset)) / 24_000) * 20_000,
        );
      const bytes = new Uint8Array(samples.buffer);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    };
    // What arrives at the <audio> element, measured on its WebRTC track.
    let heardPeak = 0;
    let heard1k = 0;
    let probe: AudioContext | null = null;
    if (playing !== undefined) {
      probe = new AudioContext();
      await probe.resume();
      const analyser = probe.createAnalyser();
      analyser.fftSize = 2048;
      probe.createMediaStreamSource(playing).connect(analyser);
      const timer = setInterval(() => {
        const data = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(data);
        for (const sample of data) heardPeak = Math.max(heardPeak, Math.abs(sample));
        const bins = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(bins);
        const bin = Math.round((1000 / probe!.sampleRate) * analyser.fftSize);
        heard1k = Math.max(heard1k, bins[bin] ?? -Infinity);
      }, 50);
      setTimeout(() => clearInterval(timer), 4000);
    }
    const micBefore = sent.filter((message) => message.t === "mic-pcm").length;
    for (let frame = 0; frame < 30; frame++) {
      link.play(toneFrame(frame * 2048));
      await sleep(80);
    }
    await sleep(1000);
    // Correlation between the tone played and what the microphone sent meanwhile.
    const forwarded: number[] = [];
    for (const message of sent.slice(micBefore)) {
      if (message.t !== "mic-pcm") continue;
      const binary = atob(message.pcm!);
      for (let index = 0; index + 1 < binary.length; index += 2) {
        const value = binary.charCodeAt(index) | (binary.charCodeAt(index + 1) << 8);
        forwarded.push((value >= 0x8000 ? value - 0x10000 : value) / 32767);
      }
    }
    let best = 0;
    for (let phase = 0; phase < 24; phase++) {
      let dot = 0;
      let a = 0;
      let b = 0;
      for (let index = 0; index < forwarded.length; index++) {
        const reference = Math.sin((2 * Math.PI * 1000 * (index + phase)) / 24_000);
        dot += forwarded[index]! * reference;
        a += forwarded[index]! ** 2;
        b += reference ** 2;
      }
      if (a > 0 && b > 0) best = Math.max(best, Math.abs(dot) / Math.sqrt(a * b));
    }
    const micFrames = sent.filter((message) => message.t === "mic-pcm").length - micBefore;
    link.setMic("t1", false);
    link.dispose();
    void probe?.close();
    return {
      route,
      elementsBeforeVoice,
      micOk,
      constraints,
      settings: {
        echoCancellation: settings.echoCancellation,
        noiseSuppression: settings.noiseSuppression,
        autoGainControl: settings.autoGainControl,
      },
      elements: elements.length,
      elementInDocument,
      elementAutoplay: element?.autoplay ?? false,
      tracks: playing?.getAudioTracks().length ?? 0,
      heardPeak,
      heard1k,
      micFrames,
      correlation: best,
      elementsAfterDispose: document.querySelectorAll("audio").length,
    };
  });
  stopTapping();
  await context.close();
  console.log(`viewer (${engine}):`, JSON.stringify(result));
  assert.equal(result.elementsBeforeVoice, 0, "nothing is set up before voice is used");
  assert.equal(result.route, "webrtc", "the sound plays through the WebRTC path");
  assert.ok(result.micOk, "the microphone opens");
  assert.deepEqual(result.constraints, [
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } },
  ]);
  if (result.settings.echoCancellation !== undefined)
    assert.equal(result.settings.echoCancellation, true, "the browser applies echo cancellation");
  assert.equal(result.elements, 1, "one <audio> element plays it");
  assert.ok(result.elementInDocument, "in the document that holds the microphone");
  assert.equal(result.tracks, 1, "carrying the received WebRTC track");
  if (engine === "chromium") {
    assert.ok(result.heardPeak > 0.2, `the tone arrives on the WebRTC track (${result.heardPeak})`);
    assert.ok(result.heard1k > -40, `at 1 kHz (${result.heard1k} dB)`);
  }
  assert.ok(result.micFrames > 0, "the microphone keeps sending while Claude speaks (barge-in)");
  assert.ok(
    result.correlation < 0.3,
    `nothing feeds the tone into the microphone (${result.correlation})`,
  );
  assert.equal(result.elementsAfterDispose, 0);
}

/**
 * WebKit starts a new context as someone acts, or while the page records from a device, which it does not
 * here: somebody goes on tapping. What it returns ends that.
 */
async function tapping(page: Page): Promise<() => void> {
  const tap = () => page.mouse.click(5, 5);
  await tap();
  const taps = setInterval(() => void tap().catch(() => undefined), 500);
  return () => clearInterval(taps);
}

/** What a phone does to a page in the background, or a page that changes its mind, does to the microphone. */
async function comesBack(browser: Browser, engine: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(toneForMicrophone);
  await load(page, "viewer.js");
  const stopTapping = await tapping(page);
  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const { asked } = window as unknown as { asked: { times: number; most: number } };
    const [contexts, streams]: [AudioContext[], MediaStream[]] = [[], []];
    const { createMediaStreamSource } = AudioContext.prototype;
    AudioContext.prototype.createMediaStreamSource = function (stream) {
      contexts.push(this);
      streams.push(stream);
      return createMediaStreamSource.call(this, stream);
    };
    const link = (window as any).ViewerVoice.createVoiceLink();
    let sent: { t: string; pcm: string; ok?: boolean; report?: object }[] = [];
    const reports: object[] = [];
    link.setSender((message: any) =>
      message.report === undefined ? sent.push(message) : reports.push(message.report),
    );
    /** How many times as much sound as the clock has passed comes in a second, and how loud it is. */
    const listen = async () => {
      sent = [];
      const from = performance.now();
      await sleep(1000);
      const seconds = (performance.now() - from) / 1000;
      const frames = sent.filter(({ t }) => t === "mic-pcm").map(({ pcm }) => atob(pcm));
      const bytes = frames.reduce((sum, frame) => sum + frame.length, 0);
      const last = frames.at(-1) ?? "";
      let peak = 0;
      for (let at = 0; at + 1 < last.length; at += 2) {
        const value = last.charCodeAt(at) | (last.charCodeAt(at + 1) << 8);
        peak = Math.max(peak, Math.abs(value >= 0x8000 ? value - 0x10000 : value) / 32_767);
      }
      return { pace: Number((bytes / 2 / 24_000 / seconds).toFixed(2)), peak };
    };
    const scenes: Record<string, { pace: number; peak: number }> = {};
    link.unlock();
    link.setMic("t1", true);
    await sleep(1000);
    scenes["the microphone"] = await listen();
    // Interrupted for good: its light is on, and no frame comes.
    contexts.at(-1)!.resume = () => new Promise(() => undefined);
    await contexts.at(-1)!.suspend();
    scenes["as its context is stopped"] = await listen();
    await sleep(1000);
    scenes["a context stopped behind it"] = await listen();
    // On the way back to the page, it goes on once it is told to.
    await contexts.at(-1)!.suspend();
    link.seen();
    await sleep(1500);
    scenes["back at the page"] = await listen();
    for (const track of streams.at(-1)!.getTracks()) track.stop();
    await sleep(2000);
    scenes["a track that the device ended"] = await listen();
    const times = asked.times;
    for (const on of [false, true, false, true, false, true]) link.setMic("t1", on);
    await sleep(1000);
    scenes["off and on, and again"] = await listen();
    link.setMic("t1", false);
    scenes["off"] = await listen();
    const isOpen = streams.some((stream) =>
      stream.getTracks().some((track) => track.readyState === "live"),
    );
    link.dispose();
    return { scenes, reports, isOpen, asked: asked.times - times, most: asked.most };
  });
  stopTapping();
  await context.close();
  console.log(`comes back (${engine}):`, JSON.stringify(result));
  const silent = ["as its context is stopped", "off"];
  for (const [name, { pace, peak }] of Object.entries(result.scenes))
    if (silent.includes(name)) assert.ok(pace < 0.3, `${name}: nothing (${pace})`);
    else {
      assert.ok(pace > 0.7 && pace < 1.3, `${name}: all of the sound once (${pace})`);
      assert.ok(peak > 0.05, `${name}: it is heard (${peak})`);
    }
  assert.equal(result.isOpen, false, "no capture is left open");
  assert.deepEqual([result.asked, result.most], [1, 1], "the device is asked once at a time");
  assert.equal((result.reports.at(-1) as { level: string }).level, "loud");
}

const args = [
  "--mute-audio",
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
];
try {
  if (process.env.VOICE_SMOKE_ONLY !== "viewer") {
    const cdp = process.env.VOICE_SMOKE_CDP;
    const chrome =
      cdp !== undefined
        ? await chromium.connectOverCDP(cdp)
        : // As the server runs it: no capture device, no fake one either.
          await chromium.launch({
            executablePath: process.env.CHROME_PATH,
            args: ["--mute-audio"],
          });
    try {
      await serverSide(chrome);
      await busyPage(chrome);
      await pageSounds(chrome);
      await lateMicrophone(chrome);
    } finally {
      await chrome.close();
    }
  }
  if (process.env.VOICE_SMOKE_ONLY !== "server") {
    const viewer =
      engine === "webkit"
        ? await webkit.launch()
        : await chromium.launch({ executablePath: process.env.CHROME_PATH, args });
    try {
      await busyDevice(viewer);
      await comesBack(viewer, engine);
      await viewerSide(viewer, engine);
      await viewerSounds(viewer, engine);
    } finally {
      await viewer.close();
    }
  }
  console.log("voice echo smoke: ok");
} finally {
  server.close();
}
