// Claude's voice must not come back as the person's microphone. Two places could carry it back,
// and this checks both in a real browser:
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
// VOICE_SMOKE_BROWSER=chromium (default) or webkit picks the viewer's engine; CHROME_PATH picks
// the Chromium binary (Playwright's own by default); VOICE_SMOKE_CDP connects to a Chromium that
// is already running (e.g. the one in the server image) for the "server" part instead.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium, webkit, type Browser, type Page } from "playwright";

const require = createRequire(resolve("packages/agent/package.json"));
const esbuild = require("esbuild") as typeof import("esbuild");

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
  });
  return result.outputFiles[0]!.text;
}

const scripts = {
  agent: await bundle("packages/agent/src/voice.ts", "AgentVoice"),
  viewer: await bundle("packages/viewer/src/media/voice.ts", "ViewerVoice"),
};

const server = createServer((request, response) => {
  const name = request.url?.slice(1) ?? "";
  if (name === "agent.js" || name === "viewer.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(scripts[name === "agent.js" ? "agent" : "viewer"]);
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><meta charset=utf-8><title>voice</title><body></body>");
});
await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
const port = (server.address() as { port: number }).port;
const host = process.env.VOICE_SMOKE_HOST ?? "127.0.0.1";
const origin = `http://${host === "127.0.0.1" ? "localhost" : host}:${port}`;

async function load(page: Page, script: string) {
  await page.goto(`${origin}/`);
  // tsx keeps function names with a helper the page does not have.
  await page.evaluate("globalThis.__name = (fn) => fn");
  await page.addScriptTag({ url: `${origin}/${script}` });
}

/** The page plays a tone the way Claude speaks and records its own microphone meanwhile. */
async function serverSide(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await load(page, "agent.js");
  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const outgoing: { audio?: string; mic?: boolean }[] = [];
    const bridge = (window as any).AgentVoice.installVoiceBridge(window, (message: any) =>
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
  await page.mouse.click(5, 5);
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

const engine = process.env.VOICE_SMOKE_BROWSER ?? "chromium";
/** On nobody's speaker: Chromium is muted, and WebKit, which has no such switch, finds no server. */
const SILENT_ENV = {
  ...process.env,
  PULSE_SERVER: "unix:/nonexistent",
  PIPEWIRE_REMOTE: "/nonexistent",
  ALSA_CONFIG_PATH: "/dev/null",
};
const args = [
  "--mute-audio",
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
];
try {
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
  } finally {
    await chrome.close();
  }
  if (process.env.VOICE_SMOKE_ONLY !== "server") {
    const viewer =
      engine === "webkit"
        ? await webkit.launch({ env: SILENT_ENV })
        : await chromium.launch({ executablePath: process.env.CHROME_PATH, args });
    try {
      await viewerSide(viewer, engine);
    } finally {
      await viewer.close();
    }
  }
  console.log("voice echo smoke: ok");
} finally {
  server.close();
}
