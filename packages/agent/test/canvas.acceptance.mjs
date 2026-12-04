/** P2-CANVAS acceptance: the agent's canvas sampler emits bitmap events for an animated canvas. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { createAgentBundle } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  // Hardened (the default), canvases are sampled only on the sites listed for it: every site here.
  await page.evaluateOnNewDocument(createAgentBundle({ canvas: { sites: ["*"], quality: 0.42 } }));
  await page.goto(
    `data:text/html,${encodeURIComponent(`<!doctype html>
      <canvas id="chart" width="320" height="180"></canvas>
      <script>
        const canvas = document.querySelector('#chart');
        const context = canvas.getContext('2d');
        let frame = 0;
        const draw = () => {
          frame += 1;
          context.fillStyle = 'hsl(' + (frame % 360) + ' 80% 50%)';
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.fillStyle = 'white';
          context.fillRect(frame % canvas.width, 20, 24, 140);
          requestAnimationFrame(draw);
        };
        requestAnimationFrame(draw);
      </script>`)}`,
    { waitUntil: "load" },
  );

  await page.waitForFunction(
    () => {
      const wire = window.__mirror_chunks.join("");
      return (wire.match(/\"source\":9/g) ?? []).length >= 4;
    },
    { timeout: 5_000 },
  );
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 700));

  const messages = decodeChunks(await page.evaluate(() => [...window.__mirror_chunks]));
  const canvasEvents = messages
    .filter((message) => message.kind === "rrweb")
    .map((message) => message.e)
    .filter((event) => event.type === 3 && event.data.source === 9);

  assert(canvasEvents.length >= 4, "animated canvas emitted too few snapshots");
  const commands = canvasEvents.flatMap((event) => event.data.commands ?? []);
  assert(commands.some((command) => command.property === "clearRect"));
  const draw = commands.find((command) => command.property === "drawImage");
  assert(draw, "snapshot bitmap draw command did not arrive");
  assert.equal(draw.args[0].rr_type, "ImageBitmap");
  assert.equal(draw.args[0].args[0].rr_type, "Blob");
  assert.equal(draw.args[0].args[0].type, "image/webp");
  assert(draw.args[0].args[0].data[0].base64.length > 0, "snapshot bitmap payload is empty");

  const durationSeconds = (canvasEvents.at(-1).timestamp - canvasEvents[0].timestamp) / 1_000;
  const observedFps = (canvasEvents.length - 1) / durationSeconds;
  // At most 4 a second: each pass waits 250 ms after the last one has finished.
  assert(
    observedFps >= 2.5 && observedFps <= 4.5,
    `the canvas sampler (4fps at most) emitted at ${observedFps.toFixed(1)}fps`,
  );

  console.log(
    `P2-CANVAS acceptance: animated 2D canvas emitted ${canvasEvents.length} WebP bitmap snapshots at ${observedFps.toFixed(1)}fps`,
  );
} finally {
  await browser.close();
}
