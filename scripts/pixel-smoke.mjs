// Controlled UI fixture only: never connects to the user's browser or a CAPTCHA service.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { serveViewer } from "./lib/viewer-server.mjs";
import { screenshot, writeArtifact } from "./lib/artifacts.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use scripts/limited-run.sh");
const timer = watchdog(90_000);
const require = createRequire(new URL("../packages/gateway/package.json", import.meta.url));
const { WebSocketServer } = require("ws");
const { server, origin } = await serveViewer("独立会话 1");
const wss = new WebSocketServer({ server, path: "/ws" });
const inputs = [];
const views = [];
let pixel = "";
let lastMode = "dom";
let sequence = 1,
  epoch = 1;
const document = {
  type: 0,
  id: 1,
  childNodes: [
    { type: 1, id: 2, name: "html", publicId: "", systemId: "" },
    {
      type: 2,
      id: 3,
      tagName: "html",
      attributes: {},
      childNodes: [
        { type: 2, id: 4, tagName: "head", attributes: {}, childNodes: [] },
        {
          type: 2,
          id: 5,
          tagName: "body",
          attributes: {},
          childNodes: [
            {
              type: 2,
              id: 6,
              tagName: "h1",
              attributes: {},
              childNodes: [{ type: 3, id: 7, textContent: "Controlled remote-page fixture" }],
            },
          ],
        },
      ],
    },
  ],
};
wss.on("connection", (socket) => {
  let mode = lastMode,
    width = 1280,
    height = 800,
    frameTimer;
  const send = (message) => socket.readyState === 1 && socket.send(JSON.stringify(message));
  const frame = () => send({ t: "px", tab: "fixture", data: pixel, w: width, h: height });
  const snapshot = (reason) => {
    const timestamp = Date.now();
    send({
      t: "snapshot",
      tab: "fixture",
      epoch: ++epoch,
      seq: sequence++,
      reason,
      data: [
        { type: 4, timestamp, data: { href: "https://fixture.test", width, height } },
        { type: 2, timestamp, data: { node: document, initialOffset: { top: 0, left: 0 } } },
      ],
    });
  };
  send({
    t: "hello",
    viewerId: "fixture-driver",
    role: "driver",
    sessionId: "fixture",
    serverTs: Date.now(),
  });
  send({
    t: "tabs",
    tabs: [{ id: "fixture", title: "Fixture", url: "https://fixture.test", active: true }],
  });
  snapshot("nav");
  if (mode === "px") frameTimer = setInterval(frame, 16);
  socket.on("close", () => clearInterval(frameTimer));
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.t === "ping")
      send({ t: "pong", id: message.id, sentTs: message.sentTs, serverTs: Date.now() });
    if (message.t === "view") {
      views.push(message);
      width = message.w;
      height = message.h;
      snapshot("viewport");
      if (mode === "px") frame();
    }
    if (message.t === "mode") {
      mode = lastMode = message.mode;
      clearInterval(frameTimer);
      send({ t: "mode", tab: "fixture", mode });
      if (mode === "px") {
        frame();
        frameTimer = setInterval(frame, 16);
      } else snapshot("resync");
    }
    if (message.t === "ptr") inputs.push(message);
  });
});
const browser = await chromium.launch({
  executablePath: chromePath(),
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
pixel = await page.evaluate(() => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 2;
  const context = canvas.getContext("2d");
  context.fillStyle = "#264653";
  context.fillRect(0, 0, 2, 2);
  return canvas.toDataURL("image/png");
});
await page.addInitScript(() => {
  window.__flicker = { track: false, blanks: 0, samples: 0, sizeWrites: 0 };
  for (const name of ["width", "height"]) {
    const original = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, name);
    Object.defineProperty(HTMLCanvasElement.prototype, name, {
      ...original,
      set(value) {
        if (this.classList.contains("px-canvas") && window.__flicker.track)
          window.__flicker.sizeWrites++;
        original.set.call(this, value);
      },
    });
  }
  const NativeImage = window.Image;
  window.Image = function (...args) {
    const image = new NativeImage(...args);
    let handler = null;
    Object.defineProperty(image, "onload", {
      configurable: true,
      get: () => handler,
      set: (value) => {
        handler = value;
      },
    });
    image.addEventListener("load", (event) => setTimeout(() => handler?.call(image, event), 45));
    return image;
  };
  window.Image.prototype = NativeImage.prototype;
  const sample = () => {
    if (window.__flicker.track) {
      const canvas = document.querySelector("#mirror-host canvas");
      if (!canvas || canvas.getContext("2d").getImageData(0, 0, 1, 1).data[3] === 0)
        window.__flicker.blanks++;
      window.__flicker.samples++;
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
});
const checks = {};
try {
  await page.goto(origin + "/?sid=client-1");
  await page.waitForFunction(
    () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
  );
  const toolbarVisible = () =>
    page.locator(".shell-views").evaluate((button) => {
      const box = button.getBoundingClientRect(),
        header = button.closest("header").getBoundingClientRect(),
        host = document.querySelector("#mirror-host").getBoundingClientRect();
      return (
        box.width > 0 &&
        box.top >= header.top &&
        box.bottom <= header.bottom + 1 &&
        box.left >= 0 &&
        box.right <= innerWidth &&
        header.bottom <= host.top + 1
      );
    });
  for (const viewport of [
    { width: 1360, height: 1000 },
    { width: 800, height: 700 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(700);
    assert.equal(await toolbarVisible(), true);
  }
  checks.toolbarVisibleDesktopTabletMobile = true;
  /** The page goes on behind its picture, which covers all of it. */
  const pictureOverPage = async () => {
    const covered = await page.evaluate(() => {
      const box = document.querySelector("#mirror-host").getBoundingClientRect();
      const at = [0.02, 0.5, 0.98].flatMap((x) => [0.02, 0.5, 0.98].map((y) => [x, y]));
      return at.every(([x, y]) =>
        document
          .elementFromPoint(box.left + box.width * x, box.top + box.height * y)
          .matches(".px-glass"),
      );
    });
    // One in a new size is put together step by step, and only then takes the place of the other.
    await page.waitForFunction(() => {
      const stages = [...document.querySelectorAll("#mirror-host .mirror-stage")];
      return stages.length === 1 && !stages[0].dataset.parked && stages[0].querySelector("iframe");
    });
    return covered;
  };
  await page.waitForFunction(
    () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
  );
  // Phones show only the current view's button; switch at desktop width, where both show.
  await page.setViewportSize({ width: 1360, height: 1000 });
  await page.locator('[data-view-mode="px"]').click();
  const canvas = page.locator("#mirror-host canvas");
  await canvas.evaluate((element) => (element.dataset.fixture = "original"));
  await page.setViewportSize({ width: 900, height: 700 });
  const hostSize = await page.locator("#mirror-host").evaluate((host) => ({
    w: host.clientWidth,
    h: host.clientHeight,
  }));
  for (let attempt = 0; attempt < 30; attempt++) {
    if (views.at(-1)?.w === hostSize.w && views.at(-1)?.h === hostSize.h) break;
    await page.waitForTimeout(100);
  }
  assert.equal(views.at(-1).w, hostSize.w);
  assert.equal(views.at(-1).h, hostSize.h);
  await page.waitForFunction(
    () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
  );
  assert.equal(await pictureOverPage(), true);
  await page.waitForFunction(() => {
    const canvas = document.querySelector("#mirror-host canvas");
    return (
      canvas?.dataset.fixture === "original" &&
      canvas.width === 2 &&
      canvas.height === 2 &&
      canvas?.getContext("2d").getImageData(0, 0, 1, 1).data[3] === 255
    );
  });
  await page.locator(".px-glass").click();
  await page.waitForTimeout(100);
  assert(
    inputs.some(
      (input) => input.nodeId === -1 && input.kind === "down" && input.vx > 0 && input.vy > 0,
    ),
  );
  checks.pixelResizePreservesCanvasAndInput = true;
  await page.evaluate(() => {
    window.__flicker.track = true;
  });
  await page.waitForTimeout(1500);
  const metrics = await page.evaluate(() => {
    window.__flicker.track = false;
    return window.__flicker;
  });
  assert(metrics.samples > 5);
  assert.equal(metrics.blanks, 0);
  assert.equal(metrics.sizeWrites, 0);
  checks.continuousFramesPreservePaint = true;
  const countBefore = views.length;
  await page.evaluate(() => {
    for (let i = 0; i < 10; i++) window.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(700);
  assert.equal(views.length, countBefore);
  checks.sameGeometryDoesNotResync = true;
  const socket = [...wss.clients][0];
  socket.send(
    JSON.stringify({
      t: "snapshot",
      tab: "background",
      epoch: 50,
      seq: 50,
      reason: "resync",
      data: [
        {
          type: 4,
          timestamp: Date.now(),
          data: { href: "https://background.test", width: 900, height: 600 },
        },
        {
          type: 2,
          timestamp: Date.now(),
          data: { node: document, initialOffset: { top: 0, left: 0 } },
        },
      ],
    }),
  );
  await page.waitForTimeout(500);
  assert.equal(await page.locator("#mirror-host canvas").count(), 1);
  assert.equal(await pictureOverPage(), true);
  assert.equal(views.length, countBefore);
  checks.backgroundSnapshotDoesNotReplacePicture = true;
  socket.close(1012, "controlled reconnect");
  await page.waitForFunction(
    () =>
      document.querySelector("#shell")?.getAttribute("data-connection") === "open" &&
      document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
  );
  for (let attempt = 0; attempt < 30 && views.length === countBefore; attempt++)
    await page.waitForTimeout(100);
  assert(views.length > countBefore);
  assert.equal(await page.locator("#mirror-host canvas").count(), 1);
  checks.reconnectPreservesPictureAndRenegotiates = true;
  await page.locator('[data-view-mode="dom"]').click();
  await page.locator("#mirror-host canvas").waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
  );
  assert.equal(await page.locator("#mirror-host iframe").count(), 1);
  checks.returnToDomRenegotiates = true;
  // As in any browser, and as in its picture.
  const ground = await page
    .locator("#mirror-host iframe")
    .evaluate((frame) => frame.ownerDocument.defaultView.getComputedStyle(frame).backgroundColor);
  assert.equal(ground, "rgb(255, 255, 255)");
  checks.pageWithoutBackgroundIsWhite = true;
  await screenshot(page.locator("#shell-status"), "toolbar-fixture.png");
  await writeArtifact(
    "pixel-smoke.json",
    JSON.stringify({ fixtureOnly: true, checks }, null, 2) + "\n",
  );
  console.log(JSON.stringify({ fixtureOnly: true, checks }, null, 2));
} finally {
  clearTimeout(timer);
  await browser.close();
  for (const socket of wss.clients) socket.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
