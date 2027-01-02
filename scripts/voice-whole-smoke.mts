// Voice the whole way, both ways at once: what the page plays is what the person hears, and what the person says
// is what the page hears. Every mark (lib/voice-marks.mts) that goes in at one end comes out at the other, once
// and in its order, whatever is between them, which this test does not need to know: a page as claude.ai for the
// recorder, a real gateway, and the workbench as the gateway serves it, with its login's cookies and its rules for
// what may be loaded. Once everything is idle, once the page and the workbench are
// busy, and once the page does nothing but draw.
//
// voice-echo-smoke.mts looks at the parts by themselves. They were all right in 0.20.12, and nobody was heard:
// the workbench forbids itself any script that comes later, the recorder's as well.
//
//   pnpm run test:voice-whole
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { createServer, request as forward } from "node:http";
import { createRequire } from "node:module";
import { connect, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { decodeVoiceSamples } from "../packages/protocol/src/index";
import { chromePath } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import * as Marks from "./lib/voice-marks.mts";
import { delay, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(180_000);
/** Hardly a pause between them (each is 40 ms): one piece that is lost or sent twice, of 46 ms, is in a mark. */
const COUNT = 60;
const EVERY_S = 0.05;
const LINK = { rttMs: 60, jitterMs: 6, stallRate: 0, lossRate: 0 };
/** A phone's: now and then nothing comes for a quarter of a second, and then all at once. */
const PHONE_LINK = {
  rttMs: 130,
  jitterMs: 10,
  stallRate: 0,
  lossRate: 0,
  stalls: { every: 12, ms: 250 },
};

const esbuild = createRequire(resolve("packages/agent/package.json"))(
  "esbuild",
) as typeof import("esbuild");
const bundled = await esbuild.build({
  stdin: {
    contents: `export * from ${JSON.stringify(resolve("scripts/lib/voice-marks.mts"))};`,
    resolveDir: resolve("."),
    loader: "ts",
  },
  bundle: true,
  format: "iife",
  globalName: "Marks",
  write: false,
  target: "es2022",
});
const marks = bundled.outputFiles[0]!.text;

/** Claude's page: it plays the marks, and records what its microphone hears. */
const PAGE = `<!doctype html><html data-page="voice"><meta charset="utf-8"><title>Voice</title><p>Voice</p>
<script>${marks}</script>
<script>
  let on, heard;
  window.start = async () => {
    on = new AudioContext();
    const given = await navigator.mediaDevices.getUserMedia({ audio: true });
    heard = Marks.recordWhole(given.getAudioTracks()[0]);
  };
  window.speak = () => {
    const source = on.createBufferSource();
    const sound = Marks.marks(${COUNT}, ${EVERY_S});
    source.buffer = on.createBuffer(1, sound.length, 24000);
    source.buffer.copyToChannel(sound, 0);
    const stream = on.createMediaStreamDestination();
    source.connect(stream);
    const element = new Audio();
    element.srcObject = stream.stream;
    void element.play();
    source.start(on.currentTime + 0.3);
  };
  window.said = () => heard();
</script></html>`;

/** The person's device: its microphone gives the marks once they speak; what it plays is recorded. */
function device({ count, everyS }: { count: number; everyS: number }) {
  if (window !== top) return;
  const { recordSpeaker, recordWhole, marks } = Marks;
  const whole = recordSpeaker(recordWhole);
  let microphone: MediaStreamAudioDestinationNode | undefined;
  const get = () => {
    microphone ??= new AudioContext().createMediaStreamDestination();
    return microphone;
  };
  // A worklet in a context that plays has Safari make all its sound on a thread that is not in time (viewer's
  // voice.ts). Chromium does not mind, so it is looked at by itself.
  const [withWorklet, playing] = [new Set<AudioWorklet>(), new Set<AudioWorklet>()];
  const { addModule } = Worklet.prototype;
  AudioWorklet.prototype.addModule = function (this: AudioWorklet, ...args) {
    withWorklet.add(this);
    return addModule.apply(this, args);
  };
  const { start } = AudioBufferSourceNode.prototype;
  AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args) {
    playing.add((this.context as AudioContext).audioWorklet);
    return start.apply(this, args);
  };
  MediaDevices.prototype.getUserMedia = async () => {
    await (get().context as AudioContext).resume();
    return get().stream.clone();
  };
  Object.assign(window, {
    person: {
      speak() {
        const { context } = get();
        const source = context.createBufferSource();
        const sound = marks(count, everyS);
        source.buffer = context.createBuffer(1, sound.length, 24_000);
        source.buffer.copyToChannel(sound, 0);
        source.connect(get());
        source.start(context.currentTime + 0.3);
      },
      heard: whole,
      worklets: () => ({
        recording: withWorklet.size,
        playing: [...playing].filter((one) => withWorklet.has(one)).length,
      }),
    },
  });
}

/** The recorder's file is let through; whatever else is tried, in the workbench or in its copy of a page, is not. */
async function othersAreRefused(): Promise<string[]> {
  const ran: string[] = [];
  const copy = document.querySelector<HTMLIFrameElement>("#mirror-host iframe")!.contentDocument!;
  const own = document.querySelector<HTMLScriptElement>("script[src]")!.src;
  Object.assign(window, { ran });
  for (const [where, within] of [
    ["the workbench", document],
    ["the copy of a page", copy],
  ] as const) {
    const inline = within.createElement("script");
    inline.textContent = `top.ran.push("inline, in ${where}")`;
    within.body.append(inline);
    const file = within.createElement("script");
    file.src = `${own}?again`;
    file.onload = () => ran.push(`another file of ours, in ${where}`);
    within.body.append(file);
    const handler = within.createElement("i");
    handler.setAttribute("onclick", `top.ran.push("a handler, in ${where}")`);
    within.body.append(handler);
    handler.click();
  }
  const { audioWorklet } = new AudioContext();
  await audioWorklet.addModule(own).then(
    () => ran.push("another file as a worklet"),
    () => undefined,
  );
  await new Promise((done) => setTimeout(done, 500));
  return ran;
}

/** Nothing else gets a turn for so long at once, again and again. */
const BUSY = `void (() => {
  const until = performance.now() + ${COUNT * EVERY_S * 1_000 + 600};
  const turn = () => {
    for (const end = performance.now() + 250; performance.now() < end;);
    if (performance.now() < until) setTimeout(turn, 20);
  };
  turn();
})()`;

/**
 * Claude's page while one talks with it: something moves on it, drawn without a graphics card, and each frame takes
 * the page's whole time. What is not drawing then gets a turn once a frame, if at all, which BUSY does not show.
 */
const DRAWING = `void (() => {
  const until = performance.now() + ${COUNT * EVERY_S * 1_000 + 2_000};
  const draw = () => {
    for (const end = performance.now() + 230; performance.now() < end;);
    if (performance.now() < until) requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
})()`;

const scratch = await ScratchDirectory.make("voice-whole");
const site = createServer((_, response) =>
  response.writeHead(200, { "content-type": "text/html" }).end(PAGE),
);
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const claude = `http://claude.ai:${(site.address() as AddressInfo).port}`;
// The recorder's voice is for claude.ai alone: for this browser that is the page above.
const browser = join(scratch.path, "chrome");
await writeFile(
  browser,
  `#!/bin/bash
exec ${JSON.stringify(chromePath())} "$@" --mute-audio --no-proxy-server \\
  "--host-resolver-rules=MAP claude.ai 127.0.0.1" "--unsafely-treat-insecure-origin-as-secure=${claude}"
`,
);
await chmod(browser, 0o700);
/** The gateway asks for no login here (MIRROR_E2E). This does in its place, of what is loaded: without it, off to /gate. */
const port = await freePort();
const front = createServer((request, response) => {
  if (request.url!.startsWith("/assets/") && !request.headers.cookie?.includes("login=here"))
    return response.writeHead(302, { location: "/gate" }).end();
  const { url: path, method, headers } = request;
  const asked = forward({ host: "127.0.0.1", port, path, method, headers }, (answer) => {
    response.writeHead(answer.statusCode!, answer.headers);
    answer.pipe(response);
  });
  asked.on("error", () => response.destroy());
  request.pipe(asked);
});
front.on("upgrade", ({ method, url, rawHeaders }, socket) => {
  const to = connect(port, "127.0.0.1");
  const lines = rawHeaders.map((text, at) => text + (at % 2 === 0 ? ": " : "\r\n"));
  to.write(`${method} ${url} HTTP/1.1\r\n${lines.join("")}\r\n`);
  for (const [one, other] of [
    [socket, to],
    [to, socket],
  ] as const)
    one.on("error", () => other.destroy()).pipe(other);
});
await new Promise<void>((done) => front.listen(0, "127.0.0.1", done));
const gateway = await startE2EGateway({
  scratch,
  password: "voice-whole-only",
  env: { MIRROR_START_URL: `${claude}/`, CHROME_PATH: browser },
  port,
  publicPort: (front.address() as AddressInfo).port,
});
await gateway.ready(60_000);
const signedIn = {
  ...gateway,
  origin: `http://127.0.0.1:${(front.address() as AddressInfo).port}`,
};

const ALL = Array.from({ length: COUNT }, (_, id) => id).join(" ");

async function talk(
  when: "idle" | "busy" | "as the page draws" | "on a phone's link",
): Promise<string[]> {
  const isBusy = when === "busy";
  const viewer = await openViewer({
    gateway: signedIn,
    owner: `voice-${when.replace(/\W/g, "")}`,
    link: when === "on a phone's link" ? PHONE_LINK : LINK,
    context: { viewport: { width: 1000, height: 700 }, permissions: ["microphone"] },
  });
  try {
    const { page } = viewer;
    await page.addInitScript({
      content: `globalThis.__name = (fn) => fn; ${marks}; globalThis.Marks = Marks;`,
    });
    await page.addInitScript(device, { count: COUNT, everyS: EVERY_S });
    await page.context().addCookies([{ name: "login", value: "here", url: signedIn.origin }]);
    await page.reload();
    await viewer.shows("voice");
    // As anybody would have: a browser lets a page make a sound only after that.
    await page.mouse.click(500, 400);
    await delay(500);
    assert.deepEqual(
      await page.evaluate(othersAreRefused),
      [],
      "a script that the page must not load ran",
    );
    const [tab] = await viewer.tabs();
    await viewer.remote(tab!, "window.start().then(() => 'on')");
    await delay(1_500);
    if (isBusy) await Promise.all([page.evaluate(BUSY), viewer.remote(tab!, BUSY)]);
    if (when === "as the page draws") await viewer.remote(tab!, DRAWING);
    await Promise.all([
      page.evaluate("person.speak()"),
      viewer.remote(tab!, "void window.speak()"),
    ]);
    await delay(COUNT * EVERY_S * 1_000 + 3_000);
    const wrong: string[] = [];
    const worklets = (await page.evaluate("person.worklets()")) as { recording: number };
    assert.ok(worklets.recording > 0, "the microphone's recorder is loaded");
    assert.deepEqual(worklets, { ...worklets, playing: 0 }, "a worklet is where the sound plays");
    for (const [what, recorded] of [
      ["the page hears of the person", await viewer.remote(tab!, "window.said()")],
      ["the person hears of the page", await page.evaluate("person.heard()")],
    ] as const) {
      const sound = decodeVoiceSamples(String(recorded));
      const got = Marks.heardOrder(sound, COUNT).join(" ");
      const breaks = Marks.breaksIn(sound, COUNT, EVERY_S);
      // Claude's microphone starts 60 ms ahead, to answer soon, and learns from the first stall: pieces of what a
      // person says may be parted there, which a recognizer does not mind as an ear does.
      const mayBreak = when === "on a phone's link" && what === "the page hears of the person";
      // More than two, and it has learned nothing.
      const isRight = got === ALL && breaks.length <= (mayBreak ? 2 : 0);
      console.log(
        `${isRight ? "ok   " : "WRONG"} ${when}, ${what}: ${got || "nothing"}; breaks of ${breaks.join(", ") || "0"} ms`,
      );
      if (!isRight) wrong.push(`${when}, ${what}`);
    }
    return wrong;
  } finally {
    await viewer.close();
  }
}

try {
  const wrong = [
    ...(await talk("idle")),
    ...(await talk("busy")),
    ...(await talk("as the page draws")),
    ...(await talk("on a phone's link")),
  ];
  if (wrong.length > 0)
    console.log(
      gateway
        .logs()
        .split("\n")
        .filter((line) => line.startsWith("voice:"))
        .join("\n"),
    );
  assert.deepEqual(wrong, []);
} finally {
  clearTimeout(timer);
  await gateway.stop();
  site.close();
  front.close();
}
process.exit();
