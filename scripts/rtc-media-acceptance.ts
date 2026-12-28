/**
 * Headful end-to-end acceptance for the production canvas-WebRTC media lane.
 *
 * This starts the current multi-profile gateway with a temporary profile, leases one session,
 * opens the built viewer App, and serves a moving VP8 MSE fixture under
 * require-trusted-types-for 'script'.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { ownDisplay } from "../packages/gateway/src/browser/own-display.test-util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { chromePath } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { delay, waitFor as waitForValue } from "./lib/wait.mts";

const CHROME_PATH = chromePath();
const START_TIMEOUT_MS = 60_000;
const STEP_TIMEOUT_MS = 30_000;
const POLL_MS = 100;
const MEDIA_NOTICE = "Media unavailable in DOM view — use pixel view";
const OWNER = "rtc-media";
const OWNER_HEADERS = { "x-mirror-e2e-owner": OWNER };

interface GatewaySession {
  url: string;
  sid: string;
}

interface GatewayTab {
  tab: string;
  epoch: number;
  docId: number;
  seq: number;
  url: string;
}

interface GatewayState {
  tabs: GatewayTab[];
}

interface RtcFrame {
  direction: "up" | "down";
  message: Record<string, unknown>;
}

interface RtcDiag {
  created: number;
  closed: number;
  open: number;
  tracks: Array<{ kind: string; readyState: string }>;
}

interface FrameSample {
  currentTime: number;
  frames: number;
  hash: number;
  mean: number;
  variance: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function waitFor<T>(
  description: string,
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<T> {
  return waitForValue(description, read, { timeoutMs, pollMs: POLL_MS });
}

async function run(command: string, args: string[]): Promise<void> {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  if (code !== 0) throw new Error(`${command} exited ${code}: ${output.slice(-4_000)}`);
}

async function makeVideo(path: string): Promise<void> {
  await run("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30",
    "-t",
    "60",
    "-an",
    "-c:v",
    "libvpx",
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
    "-b:v",
    "650k",
    "-f",
    "webm",
    "-y",
    path,
  ]);
}

const FIXTURE_JS = String.raw`
const video = document.querySelector('#media');
const ticks = document.querySelector('#ticks');
const events = document.querySelector('#events');
let tick = 0;
setInterval(() => { ticks.textContent = String(++tick); }, 100);
for (const name of ['mousedown', 'mouseup', 'click']) {
  video.addEventListener(name, () => {
    const key = name + 'Count';
    document.body.dataset[key] = String(Number(document.body.dataset[key] || 0) + 1);
  });
}
for (const name of ['play', 'pause', 'playing', 'ended']) {
  video.addEventListener(name, () => {
    document.body.dataset.mediaEvent = name;
    events.textContent = name + ':' + video.currentTime.toFixed(2);
  });
}
video.addEventListener('click', () => {
  if (video.paused) void video.play();
  else video.pause();
});
let workerUrl;
try {
  workerUrl = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }));
  const worker = new Worker(workerUrl);
  worker.terminate();
  document.body.dataset.workerProbe = 'unexpectedly-allowed';
} catch (error) {
  document.body.dataset.workerProbe = 'blocked';
} finally {
  if (workerUrl) URL.revokeObjectURL(workerUrl);
}
const mediaSource = new MediaSource();
video.src = URL.createObjectURL(mediaSource);
mediaSource.addEventListener('sourceopen', async () => {
  const mime = 'video/webm; codecs="vp8"';
  if (!MediaSource.isTypeSupported(mime)) throw new Error('VP8 MSE unavailable');
  const source = mediaSource.addSourceBuffer(mime);
  const bytes = await (await fetch('/clip.webm')).arrayBuffer();
  source.addEventListener('updateend', () => {
    if (mediaSource.readyState === 'open') mediaSource.endOfStream();
    video.loop = true;
    void video.play();
  }, { once: true });
  source.appendBuffer(bytes);
}, { once: true });
`;

function fixtureHtml(): string {
  return `<!doctype html>
    <html><head><meta charset="utf-8"><title>RTC MSE fixture</title></head>
    <body style="margin:0;background:#17202a;color:white;font:16px sans-serif">
      <video id="media" muted autoplay playsinline style="display:block;width:640px;height:360px;background:#000"></video>
      <p id="events">loading</p><p>tick:<span id="ticks">0</span></p>
      <script src="/fixture.js"></script>
    </body></html>`;
}

async function startFixture(videoPath: string): Promise<{ server: Server; baseUrl: string }> {
  const video = await readFile(videoPath);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture.invalid");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; connect-src 'self'; media-src 'self' blob:; worker-src blob:; require-trusted-types-for 'script'",
    );
    if (url.pathname === "/clip.webm") {
      response.setHeader("Content-Type", "video/webm");
      response.end(video);
      return;
    }
    if (url.pathname === "/fixture.js") {
      response.setHeader("Content-Type", "text/javascript");
      response.end(FIXTURE_JS);
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(fixtureHtml());
  });
  const port = await freePort();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function getState(session: GatewaySession): Promise<GatewayState> {
  const response = await fetch(`${session.url}/__e2e/state?sid=${session.sid}`, {
    headers: OWNER_HEADERS,
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`state returned ${response.status}`);
  return (await response.json()) as GatewayState;
}

async function navigate(page: Page, tab: string, url: string): Promise<void> {
  await page.evaluate(
    ({ tab, url }) => {
      const sockets = (window as unknown as { __mirrorSockets: WebSocket[] }).__mirrorSockets;
      const socket = sockets.find((candidate) => candidate.readyState === WebSocket.OPEN);
      if (!socket) throw new Error("Viewer WebSocket is not connected");
      socket.send(JSON.stringify({ t: "nav", tab, action: "go", url }));
    },
    { tab, url },
  );
}

async function remoteValue<T>(
  session: GatewaySession,
  tab: string,
  expression: string,
): Promise<T> {
  const response = await fetch(`${session.url}/__e2e/evaluate`, {
    method: "POST",
    headers: { ...OWNER_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ sid: session.sid, tab, expression }),
  });
  if (!response.ok)
    throw new Error(`evaluate returned ${response.status}: ${await response.text()}`);
  return ((await response.json()) as { value: T }).value;
}

function observeRtc(page: Page): RtcFrame[] {
  const frames: RtcFrame[] = [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/ws")) return;
    const capture = (direction: RtcFrame["direction"], payload: string | Buffer) => {
      try {
        const message = JSON.parse(String(payload)) as Record<string, unknown>;
        if (message.t === "rtc-sig") frames.push({ direction, message });
      } catch {}
    };
    socket.on("framesent", ({ payload }) => capture("up", payload));
    socket.on("framereceived", ({ payload }) => capture("down", payload));
  });
  return frames;
}

function observeUp(page: Page): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/ws")) return;
    socket.on("framesent", ({ payload }) => {
      try {
        messages.push({
          ...(JSON.parse(String(payload)) as Record<string, unknown>),
          __observedAt: Date.now(),
        });
      } catch {}
    });
  });
  return messages;
}

async function installViewerDiagnostics(context: BrowserContext): Promise<void> {
  await context.addInitScript({
    content: String.raw`(() => {
      try {
        const records = [];
        const NativePeer = globalThis.RTCPeerConnection;
        function TrackedPeer(...args) {
          const pc = new NativePeer(...args);
          const record = { pc, closed: false, tracks: [] };
          records.push(record);
          pc.addEventListener('track', (event) => record.tracks.push(event.track));
          const close = pc.close.bind(pc);
          pc.close = () => { record.closed = true; close(); };
          return pc;
        }
        TrackedPeer.prototype = NativePeer.prototype;
        Object.defineProperty(globalThis, 'RTCPeerConnection', {
          configurable: true, value: TrackedPeer, writable: true
        });
        globalThis.__mirrorRtcDiag = { records };

        const sockets = [];
        const NativeSocket = globalThis.WebSocket;
        function TrackedSocket(url, protocols) {
          const address = new URL(url, location.href);
          address.searchParams.set('e2e-owner', new URLSearchParams(location.search).get('e2e-owner'));
          const socket = protocols === undefined
            ? new NativeSocket(address)
            : new NativeSocket(address, protocols);
          sockets.push(socket);
          return socket;
        }
        TrackedSocket.prototype = NativeSocket.prototype;
        for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
          Object.defineProperty(TrackedSocket, key, { value: NativeSocket[key] });
        }
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true, value: TrackedSocket, writable: true
        });
        globalThis.__mirrorSockets = sockets;
      } catch (error) {
        globalThis.__mirrorRtcDiagError = String(error && error.stack || error);
      }
    })();`,
  });
}

async function rtcDiag(page: Page): Promise<RtcDiag> {
  return page.evaluate(() => {
    const scope = window as unknown as {
      __mirrorRtcDiagError?: string;
      __mirrorRtcDiag?: {
        records: Array<{ pc: RTCPeerConnection; closed: boolean; tracks: MediaStreamTrack[] }>;
      };
    };
    if (scope.__mirrorRtcDiag === undefined) {
      throw new Error(
        `RTC diagnostics missing: ${scope.__mirrorRtcDiagError ?? "init script absent"}`,
      );
    }
    const records = scope.__mirrorRtcDiag.records;
    return {
      created: records.length,
      closed: records.filter((record) => record.closed).length,
      open: records.filter((record) => !record.closed).length,
      tracks: records.flatMap((record) =>
        record.tracks.map((track) => ({ kind: track.kind, readyState: track.readyState })),
      ),
    };
  });
}

async function sampleVideo(page: Page): Promise<FrameSample | undefined> {
  return page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>("#mirror-host iframe");
    const video = iframe?.contentDocument?.querySelector<HTMLVideoElement>("#media");
    if (video === null || video === undefined || video.readyState < 2 || video.videoWidth === 0) {
      return undefined;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 90;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) return undefined;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let sum = 0;
    let sumSquares = 0;
    let hash = 2_166_136_261;
    let count = 0;
    for (let index = 0; index < pixels.length; index += 64) {
      const value = (pixels[index] ?? 0) + (pixels[index + 1] ?? 0) + (pixels[index + 2] ?? 0);
      sum += value;
      sumSquares += value * value;
      hash = Math.imul(hash ^ value, 16_777_619) >>> 0;
      count += 1;
    }
    const mean = sum / count / 3;
    const variance = sumSquares / count - (sum / count) ** 2;
    return {
      currentTime: video.currentTime,
      frames: video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
      hash,
      mean,
      variance,
    };
  });
}

async function samplePixelView(page: Page): Promise<number | undefined> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>("#mirror-host canvas.px-canvas");
    if (canvas === null || canvas.width < 2 || canvas.height < 2) return undefined;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) return undefined;
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2_166_136_261;
    let nonBlack = 0;
    const stride = Math.max(4, Math.floor(data.length / 2_000 / 4) * 4);
    for (let index = 0; index < data.length; index += stride) {
      const value = (data[index] ?? 0) + (data[index + 1] ?? 0) + (data[index + 2] ?? 0);
      if (value > 20) nonBlack += 1;
      hash = Math.imul(hash ^ value, 16_777_619) >>> 0;
    }
    return nonBlack > 20 ? hash : undefined;
  });
}

function hasSignal(
  frames: readonly RtcFrame[],
  direction: RtcFrame["direction"],
  field: "sdp" | "candidate",
): boolean {
  return frames.some(({ direction: candidateDirection, message }) => {
    if (candidateDirection !== direction) return false;
    const payload = message.payload;
    if (
      typeof payload !== "object" ||
      payload === null ||
      (payload as { type?: unknown }).type !== "signal"
    ) {
      return false;
    }
    const signal = (payload as { signal?: unknown }).signal;
    return typeof signal === "object" && signal !== null && field in signal;
  });
}

function requestedLanes(frames: readonly RtcFrame[]): string[] {
  return frames.flatMap(({ direction, message }) => {
    const payload = message.payload as { type?: unknown } | undefined;
    return direction === "up" && payload?.type === "video" && typeof message.lane === "string"
      ? [message.lane]
      : [];
  });
}

async function waitForLiveTrack(page: Page, minimumCreated = 1): Promise<RtcDiag> {
  return waitFor("one live remote video track", async () => {
    const diag = await rtcDiag(page);
    return diag.created >= minimumCreated &&
      diag.open === 1 &&
      diag.tracks.some((track) => track.kind === "video" && track.readyState === "live")
      ? diag
      : undefined;
  });
}

async function main(): Promise<void> {
  const scratch = await ScratchDirectory.make("mirror-rtc-media");
  const clip = join(scratch.path, "moving.webm");
  const display = await ownDisplay();
  console.log("rtc-media: generating moving VP8 fixture");
  await makeVideo(clip);
  const fixture = await startFixture(clip);
  // The gateway's dev command, headful with WebRTC on.
  const gateway = await startE2EGateway({
    scratch,
    password: "rtc-media-fixture-only",
    command: ["-F", "@mirror/gateway", "dev"],
    env: {
      CHROME_PATH,
      CHROME_HEADFUL: "1",
      MIRROR_START_URL: "about:blank",
      MIRROR_DISABLE_RTC: "0",
    },
    logLimit: 200_000,
  });
  const gatewayUrl = gateway.origin;
  console.log(`rtc-media: starting production gateway on ${gatewayUrl}`);
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let wireDebug: Record<string, unknown>[] = [];

  try {
    await gateway.ready(START_TIMEOUT_MS, POLL_MS);
    browser = await chromium.launch({ executablePath: CHROME_PATH, headless: false });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: OWNER_HEADERS,
    });
    const response = await context.request.post(`${gatewayUrl}/api/client/session`, {
      data: { clientKey: randomUUID() },
    });
    assert(
      response.ok(),
      `Session acquisition failed: ${response.status()} ${await response.text()}`,
    );
    const { sid } = (await response.json()) as { sid: string };
    const session = { url: gatewayUrl, sid };
    await installViewerDiagnostics(context);
    const driver = await context.newPage();
    const driverFrames = observeRtc(driver);
    wireDebug = observeUp(driver);
    await driver.goto(`${gatewayUrl}/?sid=${sid}&e2e-owner=${OWNER}`, {
      waitUntil: "domcontentloaded",
    });
    await driver.locator('#mirror-host[data-input-ready="true"]').waitFor();
    const initial = await waitFor(
      "initial gateway tab",
      async () => (await getState(session)).tabs[0],
    );
    const firstUrl = `${fixture.baseUrl}/mse?document=1`;
    await navigate(driver, initial.tab, firstUrl);
    console.log("rtc-media: Trusted Types MSE page loaded; waiting for WebRTC media");

    const source = await waitFor("Trusted Types MSE source playback", async () => {
      const value = await remoteValue<{
        time: number;
        ready: number;
        worker: string;
        fixedBinding: string;
      }>(
        session,
        initial.tab,
        `(() => { const v = document.querySelector('#media'); return v && v.currentTime > 0.2 ? {
          time: v.currentTime, ready: v.readyState, worker: document.body.dataset.workerProbe,
          fixedBinding: typeof globalThis.__mirror_rtc_emit
        } : null; })()`,
      );
      return value?.time > 0.2 ? value : undefined;
    });
    assert.equal(source.worker, "blocked", "Trusted Types Worker probe was not blocked");
    assert.equal(
      source.fixedBinding,
      "undefined",
      "fixed RTC binding leaked from the production inject path",
    );

    const driverTrack = await waitForLiveTrack(driver);
    await waitFor("bidirectional SDP and ICE", () =>
      hasSignal(driverFrames, "down", "sdp") &&
      hasSignal(driverFrames, "up", "sdp") &&
      hasSignal(driverFrames, "down", "candidate") &&
      hasSignal(driverFrames, "up", "candidate")
        ? true
        : undefined,
    );
    const firstSample = await waitFor("first non-black mirrored frame", async () => {
      const sample = await sampleVideo(driver);
      return sample !== undefined && sample.mean > 8 && sample.variance > 100 ? sample : undefined;
    });
    await delay(700);
    const secondSample = await waitFor("advancing mirrored frame", async () => {
      const sample = await sampleVideo(driver);
      return sample !== undefined &&
        sample.hash !== firstSample.hash &&
        sample.currentTime > firstSample.currentTime &&
        sample.frames > firstSample.frames
        ? sample
        : undefined;
    });
    console.log("rtc-media: SDP/ICE, remote track, and advancing frames verified");

    // DOM clicks still reach the source media and rrweb mutations keep flowing while paused.
    const mirrorVideo = driver.frameLocator("#mirror-host iframe").locator("#media");
    const waitForStableViewportAgreement = () =>
      waitFor("stable viewport agreement before input", async () => {
        const view = wireDebug.findLast(({ t, tab }) => t === "view" && tab === initial.tab);
        const ready = await driver.locator("#mirror-host").getAttribute("data-input-ready");
        return ready === "true" && Date.now() - Number(view?.__observedAt) >= 1_500
          ? true
          : undefined;
      });
    await waitForStableViewportAgreement();
    const tickBefore = Number(
      await driver.frameLocator("#mirror-host iframe").locator("#ticks").textContent(),
    );
    const pointersBefore = wireDebug.filter((message) => message.t === "ptr").length;
    await mirrorVideo.click({ position: { x: 100, y: 100 } });
    await waitFor("upstream video pointer pair", () =>
      wireDebug.filter((message) => message.t === "ptr").length >= pointersBefore + 2
        ? true
        : undefined,
    );
    console.log(
      `rtc-media: relayed pointer ${JSON.stringify(wireDebug.filter((message) => message.t === "ptr").slice(-2))}`,
    );
    await waitFor("authoritative video click event", async () => {
      const count = await remoteValue<number>(
        session,
        initial.tab,
        "Number(document.body.dataset.clickCount || 0)",
      );
      return count > 0 ? count : undefined;
    });
    await waitFor("authoritative media pause", async () =>
      (await remoteValue<boolean>(session, initial.tab, "document.querySelector('#media').paused"))
        ? true
        : undefined,
    );
    await waitFor("paused media event mutation in mirror", async () =>
      (
        await driver.frameLocator("#mirror-host iframe").locator("#events").textContent()
      )?.startsWith("pause")
        ? true
        : undefined,
    );
    await waitFor("DOM mutations while media is paused", async () => {
      const tick = Number(
        await driver.frameLocator("#mirror-host iframe").locator("#ticks").textContent(),
      );
      return tick > tickBefore + 2 ? tick : undefined;
    });
    // The pause mutation can rebuild the mirrored media subtree and publish a new viewport epoch.
    // Respect the same real input gate for resume instead of racing that transition.
    await waitForStableViewportAgreement();
    const pointersBeforeResume = wireDebug.filter((message) => message.t === "ptr").length;
    const clicksBeforeResume = await remoteValue<number>(
      session,
      initial.tab,
      "Number(document.body.dataset.clickCount || 0)",
    );
    await mirrorVideo.click({ position: { x: 100, y: 100 } });
    await waitFor("upstream video resume pointer pair", () =>
      wireDebug.filter((message) => message.t === "ptr").length >= pointersBeforeResume + 2
        ? true
        : undefined,
    );
    await waitFor("authoritative video resume click event", async () => {
      const count = await remoteValue<number>(
        session,
        initial.tab,
        "Number(document.body.dataset.clickCount || 0)",
      );
      return count > clicksBeforeResume ? count : undefined;
    });
    await waitFor("authoritative media resume", async () =>
      (await remoteValue<boolean>(session, initial.tab, "document.querySelector('#media').paused"))
        ? undefined
        : true,
    );
    console.log("rtc-media: click pause/resume and concurrent DOM mutations verified");

    // Viewer disconnect closes local tracks immediately; reconnect creates a fresh lane and peer.
    const beforeDisconnect = await rtcDiag(driver);
    await context.setOffline(true);
    await driver.evaluate(() => {
      const sockets = (window as unknown as { __mirrorSockets: WebSocket[] }).__mirrorSockets;
      for (const socket of sockets) socket.close();
    });
    await waitFor("viewer disconnect RTC teardown", async () => {
      const diag = await rtcDiag(driver);
      return diag.open === 0 &&
        diag.closed > beforeDisconnect.closed &&
        diag.tracks.every((track) => track.readyState === "ended")
        ? diag
        : undefined;
    });
    await context.setOffline(false);
    const afterReconnect = await waitForLiveTrack(driver, beforeDisconnect.created + 1);
    console.log("rtc-media: disconnect teardown and reconnect verified");

    // Hard navigation rebuilds the Replayer and uses a new lane.
    const beforeNavLanes = new Set(requestedLanes(driverFrames));
    const beforeNav = await rtcDiag(driver);
    await navigate(driver, initial.tab, `${fixture.baseUrl}/mse?document=2`);
    const afterNav = await waitForLiveTrack(driver, beforeNav.created + 1);
    await waitFor("navigation lane replacement", () => {
      const lanes = requestedLanes(driverFrames);
      return lanes.some((lane) => !beforeNavLanes.has(lane)) ? true : undefined;
    });
    assert(afterNav.closed > beforeNav.closed, "navigation did not close the old peer");

    // New-tab activation, explicit switch, and tab close each dispose the old generation.
    await driver.locator("#new-tab").click();
    const secondTab = await waitFor("second active tab", async () => {
      const tabs = (await getState(session)).tabs;
      return tabs.length === 2 ? tabs.find((tab) => tab.tab !== initial.tab) : undefined;
    });
    await waitFor("tab switch teardown", async () =>
      (await rtcDiag(driver)).open === 0 ? true : undefined,
    );
    await navigate(driver, secondTab.tab, `${fixture.baseUrl}/mse?tab=2`);
    const onSecondTab = await waitForLiveTrack(driver, afterNav.created + 1);

    await driver.locator(".tab-activate").evaluateAll((buttons, expectedUrl) => {
      const button = buttons.find((candidate) => candidate.getAttribute("title") === expectedUrl);
      if (!(button instanceof HTMLButtonElement)) throw new Error(`tab ${expectedUrl} not found`);
      button.click();
    }, `${fixture.baseUrl}/mse?document=2`);
    const switchedBack = await waitForLiveTrack(driver, onSecondTab.created + 1);
    assert(switchedBack.closed > onSecondTab.closed, "tab switch did not close its peer");

    await driver.locator(".browser-tab[data-active='true'] .tab-close").click();
    await waitFor("closed tab removed", async () =>
      (await getState(session)).tabs.length === 1 ? true : undefined,
    );
    const afterClose = await waitForLiveTrack(driver, switchedBack.created + 1);
    assert(afterClose.closed > switchedBack.closed, "tab close did not close its viewer peer");
    console.log("rtc-media: navigation, tab switch, and tab close teardown verified");

    // Exercise the encrypted-media notice with a synthetic event on the playing fixture.
    // The original unencrypted video remains visible in the real pixel capture.
    const remaining = (await getState(session)).tabs[0]!;
    // A notice goes when its video begins to play, so this one has begun.
    await driver.waitForFunction(() => {
      const shown = document.querySelector<HTMLIFrameElement>(
        "#mirror-host .mirror-stage:not([data-parked]) iframe",
      );
      const video = shown?.contentDocument?.querySelector<HTMLVideoElement>("#media");
      return !!video && !video.paused && video.currentTime > 0.1;
    });
    await remoteValue(
      session,
      remaining.tab,
      "document.querySelector('#media').dispatchEvent(new Event('encrypted', { bubbles: true }))",
    );
    await waitFor("media unavailable notice", async () => {
      const notice = await driver
        .locator("#viewer-hud-layer [data-mirror-video-notice]")
        .textContent();
      return notice === MEDIA_NOTICE ? true : undefined;
    });
    assert.equal(
      await driver.locator("#mirror-host").getAttribute("data-mirror-state"),
      "live",
      "blocked media crashed the DOM mirror",
    );
    await driver.locator('[data-view-mode="px"]').click();
    const firstPx = await waitFor("non-black pixel fallback frame", () => samplePixelView(driver));
    await delay(500);
    const secondPx = await waitFor("advancing pixel fallback frame", async () => {
      const sample = await samplePixelView(driver);
      return sample !== undefined && sample !== firstPx ? sample : undefined;
    });
    // The page's own copy goes on behind the picture, and is not heard there.
    const behind = await driver.evaluate(
      () =>
        document
          .querySelector<HTMLIFrameElement>("#mirror-host .mirror-stage:not([data-parked]) iframe")
          ?.contentDocument?.querySelector<HTMLVideoElement>("#media")?.paused,
    );
    assert.equal(behind, true, "the video behind the picture plays");
    console.log(
      "rtc-media: synthetic encrypted event notice and advancing pixel fallback verified",
    );

    const finalDiag = await rtcDiag(driver);

    const drawn = (hz: string) =>
      waitFor(`a display drawn ${hz} times a second`, () =>
        /.* is drawn (\d+) times a second/s.exec(gateway.logs())?.[1] === hz ? true : undefined,
      );
    await drawn("60");
    await driver.goto("about:blank");
    await drawn("10");
    await driver.goBack({ waitUntil: "domcontentloaded" });
    await drawn("60");
    console.log("rtc-media: the display is drawn less often while nobody looks");
    console.log(
      JSON.stringify(
        {
          result: "PASS",
          trustedTypes: source,
          signaling: {
            driverFrames: driverFrames.length,
            sdp: { agentToViewer: true, viewerToAgent: true },
            ice: { agentToViewer: true, viewerToAgent: true },
            driverLanes: [...new Set(requestedLanes(driverFrames))],
          },
          advancingFrames: { first: firstSample, second: secondSample },
          lifecycle: {
            driverTrack,
            afterReconnect,
            afterNav,
            onSecondTab,
            switchedBack,
            afterClose,
            finalDiag,
          },
          fallback: {
            trigger: "synthetic encrypted event",
            notice: MEDIA_NOTICE,
            firstPx,
            secondPx,
          },
        },
        null,
        2,
      ),
    );
  } catch (error) {
    throw new Error(
      `${errorText(error)}\n--- recent viewer Up ---\n${JSON.stringify(wireDebug.slice(-20), null, 2)}\n--- gateway tail ---\n${gateway.logs().slice(-20_000)}`,
    );
  } finally {
    await browser?.close().catch(() => undefined);
    await gateway.stop();
    await closeServer(fixture.server);
    display.close();
  }
}

const mainKeepAlive = setInterval(() => undefined, 1_000);
void main().then(
  () => {
    clearInterval(mainKeepAlive);
  },
  (error) => {
    clearInterval(mainKeepAlive);
    console.error(error);
    process.exitCode = 1;
  },
);
