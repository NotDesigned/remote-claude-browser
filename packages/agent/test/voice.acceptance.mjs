/** Browser contract test: viewer audio stays isolated without invented Web API objects. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromePath } from "./harness.mjs";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(resolve(workspace, "packages/gateway/package.json"));
const puppeteer = await import(pathToFileURL(require.resolve("puppeteer-core")).href);
const fixtureSource = (
  await require("esbuild").build({
    entryPoints: [resolve(workspace, "packages/agent/src/voice.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    globalName: "VoiceFixture",
    write: false,
  })
).outputFiles[0].text;
const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  pipe: true,
  headless: true,
  args: [
    "--disable-dev-shm-usage",
    "--autoplay-policy=no-user-gesture-required",
    // What the page plays is recorded in the page; nobody has to hear it.
    "--mute-audio",
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
  ],
});
try {
  const pages = [];
  for (let i = 0; i < 2; i++) {
    const page = await browser.newPage();
    pages.push(page);
    await page.setRequestInterception(true);
    page.on(
      "request",
      (request) =>
        void request.respond({
          status: 200,
          contentType: "text/html",
          body: "<!doctype html><body>Voice fixture</body>",
        }),
    );
    await page.goto("https://voice-fixture.test/", { waitUntil: "load" });
    await page.evaluate((source) => {
      window.fixtureOriginals = {
        enumerate: navigator.mediaDevices.enumerateDevices,
        query: navigator.permissions.query,
      };
      window.fixtureAllow = false;
      window.fixtureEvents = [];
      // The fixture owns this page and bridge; production has no fixture globals.
      window.eval(
        source +
          `\nwindow.fixtureBridge=VoiceFixture.installVoiceBridge(window,start=>start(document,false),message=>{
        window.fixtureEvents.push(message);
        if(message.mic)queueMicrotask(()=>window.fixtureBridge.receive({state:window.fixtureAllow}));
      });`,
      );
    }, fixtureSource);
    const result = await page.evaluate(async () => ({
      enumerationPreserved:
        navigator.mediaDevices.enumerateDevices === window.fixtureOriginals.enumerate,
      permissionsPreserved: navigator.permissions.query === window.fixtureOriginals.query,
      permissionBrand: Object.prototype.toString.call(
        await navigator.permissions.query({ name: "microphone" }),
      ),
      devices: (await navigator.mediaDevices.enumerateDevices()).map((d) => ({
        brand: Object.prototype.toString.call(d),
        groupId: d.groupId,
      })),
      denied: await navigator.mediaDevices.getUserMedia({ audio: true }).then(
        () => null,
        (error) => error.name,
      ),
    }));
    assert.equal(result.enumerationPreserved, true);
    assert.equal(result.permissionsPreserved, true);
    assert.equal(result.permissionBrand, "[object PermissionStatus]");
    assert.equal(result.denied, "NotAllowedError");
    assert(result.devices.every((d) => d.groupId !== "viewer" && d.brand !== "[object Object]"));
  }
  const granted = await pages[0].evaluate(async () => {
    window.fixtureAllow = true;
    window.fixtureStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    return {
      stream: window.fixtureStream instanceof MediaStream,
      track: window.fixtureStream.getAudioTracks()[0] instanceof MediaStreamTrack,
      state: window.fixtureStream.getAudioTracks()[0].readyState,
    };
  });
  assert.deepEqual(granted, { stream: true, track: true, state: "live" });
  assert.equal(
    await pages[1].evaluate(() =>
      navigator.mediaDevices.getUserMedia({ audio: true }).then(
        () => null,
        (e) => e.name,
      ),
    ),
    "NotAllowedError",
  );
  assert.equal(
    await pages[0].evaluate(() => window.fixtureStream.getAudioTracks()[0].readyState),
    "live",
  );
  // The viewer says yes again when its device is another one: the page is still listening.
  assert.deepEqual(
    await pages[0].evaluate(() => {
      window.fixtureEvents = [];
      window.fixtureBridge.receive({ state: true });
      return window.fixtureEvents.map(({ mic }) => mic);
    }),
    [],
    "the microphone goes off under a page that listens",
  );
  await pages[0].evaluate(() => window.fixtureStream.getTracks().forEach((track) => track.stop()));
  // There is no camera, so the page gets nothing: the person's microphone may not be left on for it.
  const both = await pages[0].evaluate(async () => {
    window.fixtureEvents = [];
    const error = await navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then(
      () => null,
      ({ name }) => name,
    );
    return { error, mic: window.fixtureEvents.findLast(({ mic }) => mic !== undefined)?.mic };
  });
  assert.equal(both.error, "NotFoundError");
  assert.notEqual(both.mic, true, "the microphone is on, and the page has no track to stop");
  // A yes for nobody: the page has stopped asking, or it was the one before it that asked.
  const late = await pages[0].evaluate(async () => {
    window.fixtureEvents = [];
    window.fixtureBridge.receive({ state: true });
    const told = window.fixtureEvents.map(({ mic }) => mic);
    // And it is asked for again where the page wants it after that.
    window.fixtureEvents = [];
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const asked = window.fixtureEvents.map(({ mic }) => mic);
    stream.getTracks().forEach((track) => track.stop());
    return { told, asked };
  });
  assert.deepEqual(late, { told: [false], asked: [true] }, "a yes that nobody waits for");
  // Nobody answers: the page gives up after a minute, and says so.
  const unanswered = await pages[1].evaluate(async () => {
    const { setTimeout } = window;
    window.setTimeout = (callback, ms) => setTimeout(callback, ms === 60_000 ? 20 : ms);
    window.fixtureBridge.receive = ((receive) => (value) => {
      if (window.fixtureAnswers) receive(value);
    })(window.fixtureBridge.receive);
    window.fixtureAnswers = false;
    window.fixtureEvents = [];
    const error = await navigator.mediaDevices.getUserMedia({ audio: true }).then(
      () => null,
      ({ name }) => name,
    );
    window.setTimeout = setTimeout;
    return { error, told: window.fixtureEvents.map(({ mic }) => mic) };
  });
  assert.deepEqual(unanswered, { error: "NotAllowedError", told: [true, false] });
  console.log(
    "Voice native interfaces, denied/granted capture, real tracks and two-page isolation passed",
  );
} finally {
  await browser.close();
}
